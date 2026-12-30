import { readdirSync, readFileSync, existsSync, statSync } from 'fs';
import { join, posix } from 'path';
import { isRunDirectory } from '../../lib/active-workflow';

// One binding for "where is the work directory", in `./paths` (#1668). This
// file used to declare a second one as
// `join(RUNGATE_WORK_DIR || HOME, '.rungate')`, with the `join` outside the
// `||`: an absolute override resolved to `$RUNGATE_WORK_DIR/.rungate`, and a
// ship run and the test harness both set that variable, so in exactly those
// conditions IssueCloseGuard and AutoVerifyGate read a directory that does not
// exist and found no live workflow at all. It was also missing the
// `PAI_WORK_DIR` fallback that six siblings spell.
// Imported as well as re-exported: `findWorkflowState` below reads it, and a
// bare `export ... from` would not bind it in this module's scope.
import { WORK_DIR } from './paths';
import { CAT_ISSUE_NUMBER } from './comment-template';
export { WORK_DIR };
export const HARNESS_ROOT = process.env.HARNESS_ROOT || join(process.env.HOME!, 'Projects', 'rungate');

export interface HookInput {
  tool_name?: string;
  tool_input?: { command?: string; name?: string; subagent_type?: string; prompt?: string; [k: string]: unknown };
  tool_response?: { output?: string; content?: string; [k: string]: unknown } | string;
  session_id?: string;
  /**
   * The working directory the tool call was made from.
   *
   * Typed because #239 depends on it: sub-agent Bash calls reach the hooks
   * carrying the PARENT session's id, so `session_id` cannot tell two sibling
   * agents apart. Each runs in its own worktree, so the cwd can.
   */
  cwd?: string;
  [k: string]: unknown;
}

export async function parseHookInput(timeoutMs = 2000): Promise<HookInput | null> {
  try {
    const raw = await Promise.race([
      Bun.stdin.text(),
      new Promise<string>((_, reject) => setTimeout(() => reject(new Error('timeout')), timeoutMs)),
    ]);
    if (!raw?.trim()) return null;
    return JSON.parse(raw) as HookInput;
  } catch { return null; }
}

const AGENT_CONFIG: Record<string, { match: string[]; exclude: string[] }> = {
  marcus: { match: ['marcus', 'engineer', 'marcus webb'], exclude: ['council'] },
  quinn: { match: ['quinn', 'qatester', 'quinn torres'], exclude: [] },
  rook: { match: ['rook', 'pentester', 'rook blackburn'], exclude: [] },
};

export function detectAgent(toolInput: { name?: string; subagent_type?: string; prompt?: string }): { key: string; name: string } | null {
  const name = (toolInput.name || '').toLowerCase();
  const type = (toolInput.subagent_type || '').toLowerCase();
  const prompt = (toolInput.prompt || '').toLowerCase();
  for (const [key, cfg] of Object.entries(AGENT_CONFIG)) {
    if (cfg.exclude.some(ex => prompt.includes(ex))) continue;
    if (cfg.match.some(p => name.includes(p) || type === p || prompt.includes(p)))
      return { key, name: toolInput.name || key };
  }
  return null;
}

export interface WorkflowResult { path: string; data: any; slug: string }

export function findWorkflowState(issueNum?: string, phases?: string[]): WorkflowResult | null {
  if (!existsSync(WORK_DIR)) return null;
  const validPhases = phases || ['BUILD', 'VERIFY', 'SCOPE', 'SHIP', 'DONE'];
  const candidates: (WorkflowResult & { mtime: number })[] = [];

  const collect = (wfPath: string, slug: string) => {
    if (!existsSync(wfPath)) return;
    try {
      const data = JSON.parse(readFileSync(wfPath, 'utf-8'));
      if (!validPhases.includes(data.phase)) return;
      candidates.push({ path: wfPath, data, slug, mtime: statSync(wfPath).mtimeMs });
    } catch {}
  };

  // BOTH levels filtered (#1648, #1668). A hidden entry is the work dir's own
  // bookkeeping, not a run: `.archive/<slug>/workflow-state.json` is a
  // finished run, and being written last it is the newest file, so an
  // unfiltered scan hands it to every caller here. Filtering only the outer
  // level leaves the same defect one level deeper — a hidden directory INSIDE
  // a live run — and that is one filtered reading beside one unfiltered
  // reading of the same question, which no behavioural case can tell apart
  // while the outer one is right.
  try {
    for (const d of readdirSync(WORK_DIR, { withFileTypes: true }).filter(d => d.isDirectory() && isRunDirectory(d.name))) {
      collect(join(WORK_DIR, d.name, 'workflow-state.json'), d.name);
      try {
        for (const sd of readdirSync(join(WORK_DIR, d.name), { withFileTypes: true }).filter(sd => sd.isDirectory() && isRunDirectory(sd.name)))
          collect(join(WORK_DIR, d.name, sd.name, 'workflow-state.json'), `${d.name}/${sd.name}`);
      } catch {}
    }
  } catch {}

  if (!candidates.length) return null;
  if (issueNum) {
    const match = candidates.find(c => String(c.data.issue) === issueNum);
    return match ? { path: match.path, data: match.data, slug: match.slug } : null;
  }
  candidates.sort((a, b) => b.mtime - a.mtime);
  return { path: candidates[0].path, data: candidates[0].data, slug: candidates[0].slug };
}

export function extractIssueNumber(text: string): string | undefined {
  return text.match(/#(\d+)/)?.[1];
}

/**
 * The `owner/name` a `gh` command targets, or undefined if it names none.
 *
 * Split out of IssueCloseGuard (#140) so it can be tested without driving the
 * hook, and because HOOK-ARCHITECTURE-SPEC wants the logic in lib rather than
 * in the trigger.
 *
 * The previous pattern was `--repo\s+(\S+)`, which ran to the next space and
 * so captured whatever punctuation followed — `owner/name"}}'` when the close
 * appeared inside a nested shell string. The lookup then 404'd on the mangled
 * slug. That was harmless while the guard swallowed errors; now that an
 * unreadable label set blocks the close, a sloppy parse refuses legitimate
 * work. Match the slug's shape and stop.
 *
 * This parses a command string to infer what `gh` will do, which is a
 * differential by construction: anywhere the two disagree, the guard checks
 * one repository's labels and `gh` closes an issue in another. Three
 * disagreements were found by checking against the real binary rather than
 * assuming, and all three are closed here:
 *
 *   gh issue view 23 --repo a/pai-config --repo b/pai-harness  -> LAST wins
 *   gh issue view 23 -R b/pai-harness                          -> `-R` is a real alias
 *   GH_REPO=b/pai-harness gh issue view 23                     -> env is honoured
 *
 * The first was a guard bypass: taking the first occurrence let
 * `--repo unprotected/x --repo protected/y` be vetted against `unprotected/x`
 * and closed in `protected/y`.
 */
export type CloseTarget =
  | { kind: "none" }
  | { kind: "ambiguous"; reason: string }
  | { kind: "one"; issue: string; repo?: string };

/**
 * What a command closes, or a refusal to guess.
 *
 * Inferring a `gh` invocation by regex over an arbitrary shell string is a
 * parser differential by construction: wherever this disagrees with the shell
 * and with `gh`, the guard vets one issue's labels while another issue gets
 * closed. Three rounds of security review found three such disagreements in
 * three successive versions of this parser, which is the signal to stop
 * tightening the pattern and change what the pattern is FOR.
 *
 * So the parse no longer decides *what to check*. It decides *whether the
 * command is simple enough to check at all*. Anything with more than one
 * close, a command separator, a substitution, or a flag value this cannot
 * read literally is reported ambiguous, and the caller blocks. Detection
 * stays deliberately over-broad because its failure mode is now a refusal
 * rather than a wave-through.
 *
 * The bypass that forced this: `closeMatch` took the FIRST issue number while
 * the repo scan took the LAST slug, so
 *
 *     gh issue close 1 --repo unprotected/x; gh issue close 99 --repo protected/y
 *
 * vetted issue 1 against protected/y and closed 99 in it. No amount of
 * regex care fixes that class; refusing to answer does.
 */
/** A `gh issue close` anywhere in a segment, with nothing required after it. */
const GH_CLOSE = /\bgh\b.*?\bissue\b.*?\bclose\b/;

/**
 * The harness's own close path, added by #137.
 *
 * Moving workflow steps onto `scripts/github-op.ts` would otherwise have
 * walked every automated close straight around this guard — the detector
 * above looks for `gh`, and the new path is `bun scripts/github-op.ts
 * issue-update --issue N --state closed`. A control that stops applying to
 * the caller it was written for is worse than no control, because the report
 * still says it ran.
 */
const OP_CLOSE = /github-op\.ts\s+issue-update\b[^\n]*--state[\s=]+['"]?closed\b/;

const CLOSE_INVOCATION = new RegExp(`${GH_CLOSE.source}|${OP_CLOSE.source}`);

/** `https://github.com/owner/name/issues/123`, which `gh` accepts in place of a number. */
// Host-anchored. `[^\\s"'`]*?github\\.com` matched the literal anywhere in
// the URL, so https://evil.example/github.com/a/b/issues/1 yielded a/b — a
// repository gh would never have touched. Userinfo and the www. prefix are
// the only things allowed before the host.
const ISSUE_URL = /https?:\/\/(?:[^/@\s]*@)?(?:www\.)?github\.com\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)\/issues\/(\d+)/;

/** One word of a shell command as the shell would hand it to the program. */
interface ShellWord {
  /** The word with its quotes and backslashes removed (an unquoted `${ ... }` span holding a blank is kept verbatim, quotes included, #5079/#5088). */
  text: string;
  /** An unquoted character the shell would expand or reinterpret (`$ * ? [ { ( ) ~`, a leading `#`). */
  meta: boolean;
  /** Any quote or backslash took part in the word. */
  quoted: boolean;
  /** Parentheses the shell reads as grouping: unquoted ones, and a `$(` opened and closed inside double quotes. A quoted `(` is text and counts nothing (#4662). */
  parens: number;
  /** Index in `text` of the first `$(` the shell would open as a substitution, quoted with double quotes or not; -1 when none. */
  open: number;
  /** #5062: a backtick the shell would run (unquoted, in double quotes or escaped); one inside single quotes is text and sets nothing. */
  tick?: boolean;
}

/** #5079: the longest `${ ... }` span read as one word; a longer one takes the character loop, so a line of unclosed `${` stays linear. */
const BRACED_SPAN_LIMIT = 512;

/**
 * #5079: the index of the `}` that closes the `${` at `start`, counting nested braces, when the span holds a blank or tab and
 * no character the tokenizer reads on its own (an unpaired or expanding quote, backslash, backtick, newline, `;`, `|`, `&`,
 * a parenthesis or a redirect); -1 otherwise, which leaves the span to the character loop. No closing brace is the lenient path's reading too.
 * The word it makes is meta: the caller sets that, as `$` and `{` do.
 */
function bracedExpansionEnd(src: string, start: number): number {
  let depth = 0;
  let blank = false;
  let stepped = false;
  const stop = Math.min(src.length, start + BRACED_SPAN_LIMIT);
  for (let k = start + 1; k < stop; k++) {
    const ch = src[k];
    if (ch === "{") depth++;
    else if (ch === "}") { depth--; if (depth === 0) return blank && !(stepped && /gh|issue|close/.test(src.slice(start, k).replace(/["']/g, ""))) ? k : -1; }
    else if (ch === " " || ch === "\t") blank = true;
    else if (ch === '"' || ch === "'") {
      // #5088: a quote pair holding no expansion, brace, backslash or newline is text inside the span (`${a ?? ""}`): step over it. A span whose quote-stripped text spells gh, issue or close keeps the old reading (-1), so a quote-split close stays seen.
      const end = src.indexOf(ch, k + 1);
      if (end < 0 || end >= stop || /[\\`${}\n\r]/.test(src.slice(k + 1, end))) return -1;
      k = end;
      stepped = true;
    } else if (/[`\\\n\r;|&()<>]/.test(ch)) return -1;
  }
  return -1;
}

/**
 * Split a command into simple commands of words, the way a POSIX shell does:
 * `;`, `|`, `&` and newline end a command outside quotes, and quotes only
 * group. Null when a quote is left open, because then the source is not a
 * command and nothing can be read from it. `lenient` keeps an open quote's
 * text to the end instead, for the callers that only want a best reading.
 *
 * The earlier parse (#4121) read flags out of the JOINED text with regexes, so
 * a quoted `--comment` value was read as a flag, `-c--repo=evil/x` as a repo,
 * and a nested `bash -c "..."` as one string. Reading words removes the whole
 * class: what is inside one word is never a flag of its own.
 */
function tokenizeShell(src: string, lenient = false): ShellWord[][] | null {
  const commands: ShellWord[][] = [[]];
  let text = "";
  let has = false;
  let meta = false;
  let quoted = false;
  let parens = 0;
  let open = -1;
  let tick = false;
  // #5071: inside a `case` pattern list (after `in` or `;;`, up to the pattern's closing `)`) a `|` separates patterns and is no pipe.
  let caseDepth = 0;
  let patternPos = false;
  let patternParens = 0;
  let dblBracket = false;
  const endWord = () => {
    // `#23` is what an operator types for an issue; any other leading `#` would
    // start a shell comment the guard does not model.
    // The one place expansion is decided (#4135): a `$` or backtick anywhere in
    // the word, quoted or not, makes it meta. Every reader tests only `meta`.
    // #4780: a bare `[`, `[[`, `]` or `]]` is the test command's own word, not a glob head.
    const bracketWord = !quoted && /^(?:\[\[?|\]\]?)$/.test(text);
    if (has) {
      // #5092: `[[ ... ]]` is the test command's own span: its `<`, `>`, `||` and `&&` are comparison and logic operators (read in the loop below).
      // It opens at a command head and closes at its own `]]`.
      if (!quoted && text === "[[" && commands[commands.length - 1].every(w => !w.quoted && (SHELL_KEYWORDS.has(w.text) || w.text === "!"))) dblBracket = true;
      else if (!quoted && (text === "]]" || /^\]\][<>]/.test(text))) dblBracket = false;
      commands[commands.length - 1].push({ text, meta: ((meta && !bracketWord) || /[$`]/.test(text)) && !(!quoted && /^#\d+$/.test(text)), quoted, parens, open, ...(tick ? { tick } : {}) });
      const cur = commands[commands.length - 1];
      let k = 0;
      while (k < cur.length && SHELL_KEYWORDS.has(cur[k].text) && !cur[k].quoted) k++;
      if (!quoted && text === "in" && cur.length === k + 3 && cur[k].text === "case" && !cur[k].quoted) {
        caseDepth++;
        patternPos = true;
        // The first pattern list heads a command of its own, as every later one does after `;;`: a substitution in a pattern runs.
        commands.push([]);
      }
      else if (!quoted && (text === "esac" || /^esac\d*[<>]/.test(text)) && cur.length === 1 && caseDepth > 0) { caseDepth--; patternPos = false; }
    }
    text = "";
    has = false;
    meta = false;
    quoted = false;
    parens = 0;
    open = -1;
    tick = false;
  };
  const endCommand = () => {
    endWord();
    dblBracket = false;
    if (commands[commands.length - 1].length) commands.push([]);
  };
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (c === " " || c === "\t" || c === "\r") { endWord(); continue; }
    // An operator glued to the closing `]]` (`[[ a ]]&&x`) is outside the span: the pending word is the `]]` that ends it.
    if (dblBracket && !(has && !quoted && text === "]]") && (c === "<" || c === ">" || ((c === "|" || c === "&") && src[i + 1] === c))) {
      // #5092: inside `[[ ]]` these are string comparison and `||` / `&&`, never a redirect or a command separator. Each stands as a quoted word, so no reader takes it for either.
      endWord();
      const op = c === "<" || c === ">" ? c : c + c;
      commands[commands.length - 1].push({ text: op, meta: false, quoted: true, parens: 0, open: -1 });
      i += op.length - 1;
      continue;
    }
    if (patternPos) {
      // A pattern word is matched, never run: only `$` and a backtick make it meta. The unquoted `)` that closes the pattern list ends the command, so the arm's body reads as a command of its own.
      // A `|` here still ends a command, as everywhere: what it separates is only patterns, and the `)` that was the meta head of the next one is read above.
      if (c === "(" && !has) continue;
      if (c === "(") { patternParens++; text += c; has = true; continue; }
      if (c === ")") {
        if (patternParens > 0) { patternParens--; text += c; has = true; continue; }
        patternPos = false;
        endCommand();
        continue;
      }
    }
    if (c === ";" && src[i - 1] === ";" && caseDepth > 0) { patternPos = true; patternParens = 0; }
    if (c === "\n" || c === ";" || c === "|") { endCommand(); continue; }
    if (c === "&") {
      // `2>&1`, `>&2` and `&>file` are redirections, not command separators.
      if ((has && !quoted && /[<>]$/.test(text)) || (!has && src[i + 1] === ">")) {
        text += c;
        has = true;
        continue;
      }
      endCommand();
      continue;
    }
    if (c === "'") {
      const j = src.indexOf("'", i + 1);
      if (j < 0) {
        if (!lenient) return null;
        text += src.slice(i + 1);
        has = true;
        quoted = true;
        break;
      }
      text += src.slice(i + 1, j);
      i = j;
      has = true;
      quoted = true;
      continue;
    }
    if (c === '"') {
      let j = i + 1;
      let buf = "";
      let inner = 0;
      while (j < src.length && (src[j] !== '"' || inner > 0)) {
        if (src[j] === "\\" && j + 1 < src.length && '"\\$`'.includes(src[j + 1])) {
          buf += src[j + 1];
          j += 2;
        } else if (src[j] === "\\" && src[j + 1] === "\n") {
          j += 2;
        } else if (src[j] === "$" && src[j + 1] === "(") {
          if (open < 0) open = text.length + buf.length;
          buf += "$(";
          inner++;
          parens++;
          j += 2;
        } else if (src[j] === ")" && inner > 0) {
          buf += ")";
          inner--;
          parens--;
          j++;
        } else {
          buf += src[j];
          j++;
        }
      }
      if (j >= src.length && !lenient) return null;
      if (buf.includes("`")) tick = true;
      text += buf;
      i = j;
      has = true;
      quoted = true;
      continue;
    }
    if (c === "\\") {
      if (src[i + 1] === "\n") { i++; continue; }
      if (src[i + 1] === "`") tick = true;
      if (i + 1 < src.length) {
        text += src[i + 1];
        i++;
      } else {
        text += c;
      }
      has = true;
      quoted = true;
      continue;
    }
    if (c === "$" && src[i + 1] === "{") {
      // #5079: the shell reads an unquoted `${ ... }` as one word, blanks included (`k=${l%% *}`). A span that holds a blank
      // and nothing else the loop below reads specially stays one word; any other `${` takes the path it always took.
      const j = bracedExpansionEnd(src, i);
      if (j > 0) { text += src.slice(i, j + 1); i = j; has = true; meta = true; continue; }
    }
    if (c === "(") { parens++; if (src[i - 1] === "$" && text.endsWith("$") && open < 0) open = text.length - 1; }
    if (c === ")") parens--;
    if (c === "`") tick = true;
    if (patternPos ? c === "$" : /[$*?[{()]/.test(c) || (!has && (c === "~" || c === "#"))) meta = true;
    text += c;
    has = true;
  }
  endCommand();
  const read = commands.filter(words => words.length > 0);
  // #5062: on a line that may run a word's text, a backtick inside single quotes is read as one the shell runs.
  if (mayRunQuotedText(read)) for (const words of read) for (const w of words) if (w.text.includes("`")) w.tick = true;
  return read;
}

const REDIRECT = /^(?:\d+|&)?(?:>>?|<<?<?)/;
const REDIRECT_NEEDS_TARGET = /^(?:\d+|&)?(?:>>?|<<?<?)&?$/;
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const SHELLS = new Set(["bash", "sh", "zsh", "dash", "ksh"]);
const SHELL_KEYWORDS = new Set(["if", "then", "else", "elif", "do", "while", "until", "!", "{"]);
const TRANSPARENT = new Set(["command", "exec", "time", "nohup", "builtin"]);
const GH_VALUE_FLAGS = new Set(["repo", "comment", "reason", "duplicate-of"]);
const GH_SHORT_VALUE_FLAGS: Record<string, string> = { R: "repo", c: "comment", r: "reason" };
const UNQUOTED_EXPANSION = "an unquoted expansion makes the arguments unreadable — quote it or write it out literally";

type CloseRead = { kind: "close"; issue: string; repo?: string; explicitRepo: boolean };
/** What one simple command turned out to be. */
type CommandRead = CloseRead | { kind: "other"; settled?: boolean } | { kind: "ambiguous"; reason: string };

function validSlug(slug: string | undefined): string | undefined {
  if (!slug) return undefined;
  // `[A-Za-z0-9._-]+` admits `.` and `..`, so `--repo ../..` parsed as a slug
  // and reached Octokit, which built `/repos/../../issues/N` and issued it —
  // the request normalises to a different endpoint entirely. Observed: the
  // guard answering "Not Found - https://docs.github.com/rest" for a crafted
  // `--repo`. A GET with the operator's own token is a small prize, but a
  // relative segment is never part of a real `owner/name`, so refuse it.
  const parts = slug.split("/");
  if (parts.length !== 2) return undefined;
  if (parts.some(seg => !seg || seg === "." || seg === ".." || !/^[A-Za-z0-9._-]+$/.test(seg))) {
    return undefined;
  }
  return slug;
}

/** An issue number as its integer: gh and the workflow state read `023` as 23, so the guard must not vet the text "023" (#4135). */
function asInteger(digits: string): string {
  return digits.replace(/^0+(?=\d)/, "");
}

/**
 * Commands that run the command after them: a wrapper does not change what
 * runs, so a close behind one is still a close (#4135). `xargs` and `timeout`
 * are here as wrappers; xargs is also a RUNNER, which reads its string arguments.
 */
const WRAPPERS = new Set([...TRANSPARENT, ...SHELL_KEYWORDS, "sudo", "doas", "env", "timeout", "xargs", "nice", "ionice", "setsid",
  "stdbuf", "chrt", "flock", "unbuffer", "caffeinate"]);

const baseOf = (w: ShellWord | undefined): string => w?.text.split("/").pop() ?? "";

/** #5313: a bare unquoted `{` opens a command group, as a bare `(` opens a subshell (#4958): it is no command name. A word that only starts with `{` (`{a,b}`, `${x}`) is not this. */
const isBareBrace = (w: ShellWord | undefined): boolean => !!w && w.text === "{" && !w.quoted;

/**
 * #5297: whether an expansion-marked word could spell a command name. `meta` is also set by a plain `(` or `)` (`d(x y)`, `join(" ")`), which only groups or calls: a word whose only meta characters are parentheses spells gh only when the parentheses are removed and it reads `gh` (`(gh`). `$`, a backtick, a glob, a brace, `~`, a leading `#` (a heredoc line the shell may read) and an extglob `@(gh)` could stand for any name.
 */
function couldSpellCommandName(w: ShellWord | undefined): boolean {
  if (!w?.meta || isBareBrace(w)) return false;
  if (/[$`*?[{~]|^#|[?*+@!]\(/.test(w.text)) return true;
  // Two shapes of a parenthesis stay candidates, each pinned by a suite: `name()`, a function definition head whose body may run anything; and `sort)`, a `)` that closes
  // a substitution opened in an earlier command (the tokenizer splits at a pipe inside it, #5144).
  if (/^[^()\s]*\(\)$|^[^()\s]*\)$/.test(w.text)) return true;
  return w.text.replace(/[()]/g, "").split("/").pop() === "gh";
}

/**
 * The command a wrapper starts: `sudo -u root gh issue close 5` holds `gh issue
 * close 5`, `timeout 5 $G issue close` holds `$G issue close`. The wrapper's
 * own options and operands are not read, so every word that could be the
 * wrapped command's head is a candidate: the first literal `gh`, and each
 * expansion that is no path. `[words]` when the head is no wrapper.
 */
function wrappedCommands(words: ShellWord[]): ShellWord[][] {
  const out: ShellWord[][] = [words];
  if (!WRAPPERS.has(baseOf(words[0]))) return out;
  // #4794: a shell keyword (`do`, `then`, `!`) takes no operands, so what follows it IS the command. Reading every expansion after it as a possible head refused `do jq 'a $b' "$f"`.
  if (!words[0].meta && SHELL_KEYWORDS.has(words[0].text)) {
    const rest = words.slice(1);
    // An expansion head (`do $W gh issue $V 23`) may itself be a wrapper: scan what follows it for the wrapped gh, as before.
    const viaExpansion = couldSpellCommandName(rest[0]) && !ASSIGNMENT.test(rest[0].text) && !rest[0].text.includes("/") ? wrappedViaExpansion(rest) : [];
    return [...out, ...viaExpansion, ...headCommands(rest).flatMap(wrappedCommands)];
  }
  out.push(...wrappedViaExpansion(words));
  return out;
}

/** Every word after the head that could start the wrapped command: the first literal `gh`, and each expansion that is no path. */
function wrappedViaExpansion(words: ShellWord[]): ShellWord[][] {
  const out: ShellWord[][] = [];
  for (let i = 1; i < words.length; i++) {
    const w = words[i];
    // #5355: `timeout 60 bun <script>.ts …` runs the script, and every word after it is that script's argument, as it is without the wrapper (#5308): none is a command head.
    // Only when `bun` is the command the wrapper runs (nothing but its options and its duration before it): `timeout 60 find . -exec bun x.ts {} \; -exec gh …` keeps reading what follows.
    if (!w.meta && baseOf(w) === "bun" && /\.(?:ts|js|mjs)$/.test(words[i + 1]?.text ?? "") && words.slice(1, i).every(p => !p.meta && /^(?:-\S*|\d+(?:\.\d+)?[smhd]?)$/.test(p.text)) && !words.slice(i + 2).some(a => a.text.includes("$(") && (!a.quoted || /\$\(\s*[$`]|\bgh\b/.test(a.text)))) break;
    if ((!w.meta && baseOf(w) === "gh") || (couldSpellCommandName(w) && !w.text.includes("/"))) out.push(words.slice(i));
    // Past the first literal gh the words are its arguments (`xargs gh issue edit {} --add-label $L`), no command.
    if (!w.meta && baseOf(w) === "gh") break;
  }
  return out;
}

/** The `gh` command a simple command is, behind any assignments and wrappers; null when it is none. */
function ghCommand(words: ShellWord[]): ShellWord[] | null {
  const body = words.filter((w, i) => !(ASSIGNMENT.test(w.text) && words.slice(0, i).every(p => ASSIGNMENT.test(p.text))));
  return wrappedCommands(body).find(c => !c[0].meta && baseOf(c[0]) === "gh") ?? null;
}

/** The flag name and value one gh word carries, consuming the next word when the value is separate. */
function readGhFlag(words: ShellWord[], i: number): { name: string; value?: string; next: number } | "help" | { bad: string } | null {
  const w = words[i];
  let name: string | undefined;
  let inline: string | undefined;
  if (w.text.startsWith("--") && w.text.length > 2) {
    const eq = w.text.indexOf("=");
    name = eq < 0 ? w.text.slice(2) : w.text.slice(2, eq);
    if (name === "help") return "help";
    if (!GH_VALUE_FLAGS.has(name)) return { bad: `the flag --${name} is not one this guard can read — drop it, or run the close on its own` };
    inline = eq < 0 ? undefined : w.text.slice(eq + 1);
  } else if (w.text.startsWith("-") && w.text.length > 1) {
    if (w.text === "-h") return "help";
    name = GH_SHORT_VALUE_FLAGS[w.text[1]];
    if (!name) return { bad: `the flag ${w.text} is not one this guard can read — drop it, or run the close on its own` };
    const rest = w.text.slice(2).replace(/^=/, "");
    inline = rest === "" ? undefined : rest;
  } else {
    return null;
  }
  if (inline !== undefined) return { name, value: inline, next: i };
  return i + 1 < words.length ? { name, value: words[i + 1].text, next: i + 1 } : { name, next: i };
}

/** `gh ... issue close ...` read from its words; flags are read only where gh reads them. */
function readGhClose(words: ShellWord[], env: NodeJS.ProcessEnv): CommandRead {
  const positionals: string[] = [];
  let repoFlag: string | undefined;
  let sawRepoFlag = false;
  for (let i = 1; i < words.length; i++) {
    if (words[i].meta) return { kind: "ambiguous", reason: UNQUOTED_EXPANSION };
    const flag = readGhFlag(words, i);
    if (flag === null) { positionals.push(words[i].text); continue; }
    if (flag === "help") continue;
    if ("bad" in flag) {
      // `gh pr create --body ...` is no close: a flag this reader does not know decides nothing there.
      if ((positionals[0] !== undefined && positionals[0] !== "issue") || (positionals[1] !== undefined && positionals[1] !== "close")) return { kind: "other", settled: positionals[0] === "issue" && positionals[1] !== undefined };
      return { kind: "ambiguous", reason: flag.bad };
    }
    i = flag.next;
    if (flag.value === undefined) return { kind: "ambiguous", reason: `the flag ${words[i].text} has no value` };
    // The value word is consumed here, so it is checked here: an unquoted
    // `$VAR` can split into several words and shift what follows.
    if (words[i].meta) return { kind: "ambiguous", reason: UNQUOTED_EXPANSION };
    if (flag.name === "repo") {
      // The last one wins, as in gh. A value that is not a literal slug is
      // refused rather than skipped: skipping it vets a different repository.
      sawRepoFlag = true;
      repoFlag = validSlug(flag.value);
      if (!repoFlag) return { kind: "ambiguous", reason: "the --repo value is not a literal owner/name — pass it literally so it can be checked" };
    }
  }
  if (positionals[0] !== "issue" || positionals[1] !== "close") return { kind: "other", settled: positionals[0] === "issue" && positionals[1] !== undefined };
  if (positionals.length !== 3) {
    return {
      kind: "ambiguous",
      reason: positionals.length < 3
        ? "no issue number could be read from the command — pass it directly after `close`"
        : `several arguments follow close (${positionals.slice(2).join(", ")}) — close one issue per command`,
    };
  }
  const arg = positionals[2];
  const positionalUrl = arg.match(new RegExp(`^${ISSUE_URL.source}$`));
  if (positionalUrl) {
    const urlRepo = `${positionalUrl[1]}/${positionalUrl[2]}`;
    if (sawRepoFlag && repoFlag !== urlRepo) {
      return { kind: "ambiguous", reason: "the issue URL and --repo name different repositories — pass one of them" };
    }
    return { kind: "close", issue: asInteger(positionalUrl[3]), repo: urlRepo, explicitRepo: sawRepoFlag };
  }
  // A stray URL is refused rather than ignored (#143), kept as it was: reading
  // words would place it correctly, but the refusal is the pinned contract.
  if (words.some(w => ISSUE_URL.test(w.text))) {
    return { kind: "ambiguous", reason: "an issue URL appears but is not the issue being closed — pass the issue number right after `close`, or the URL as the only argument" };
  }
  const num = arg.match(/^#?(\d+)$/);
  if (!num) return { kind: "ambiguous", reason: "the issue to close is not a literal number — pass it literally so it can be checked" };
  return { kind: "close", issue: asInteger(num[1]), repo: repoFlag ?? validSlug(env.GH_REPO?.trim()), explicitRepo: sawRepoFlag };
}

/** A `gh issue <verb other than close>` command: a `close` in its paths or flag values is no verb (#4697). */
function isSettledGh(words: ShellWord[], env: NodeJS.ProcessEnv): boolean {
  if (words[0]?.meta || (words[0]?.text.split("/").pop() ?? "") !== "gh") return false;
  const read = readGhClose(words, env);
  return read.kind === "other" && read.settled === true;
}

/** Every simple command is `gh issue <verb other than close>` with a literal, unquoted head, noun and verb (#4697 round 6). */
function allPlainSettledGh(command: string, env: NodeJS.ProcessEnv): boolean {
  const commands = tokenizeShell(command);
  if (!commands || commands.length === 0) return false;
  const readDefs = definitionsAllowed(command, commands);
  const plain = (w: ShellWord | undefined, text: string) => w !== undefined && !w.meta && !w.quoted && w.text === text;
  return commands.every(raw => {
    // A closing brace ends a definition's body; a definition is its body's first command (#4728).
    if (raw.length === 1 && !raw[0].quoted && raw[0].text === "}") return true;
    let words = raw;
    const def = readDefs ? functionDefinition(raw) : null;
    if (def) {
      words = def.body;
      for (let d = functionDefinition(words); d; d = functionDefinition(words)) words = d.body;
      if (!words.length) return true;
    }
    return plain(words[0], "gh") && plain(words[1], "issue") &&
      words[2] !== undefined && !words[2].meta && !words[2].quoted && words[2].text !== "close" && isSettledGh(words, env);
  });
}

/** `github-op.ts issue-update --flag value ...`, which is strictly `--flag value`. */
function readOpClose(words: ShellWord[], at: number): CommandRead {
  const flags = new Map<string, string>();
  for (let i = at + 2; i < words.length; i++) {
    const w = words[i];
    if (w.meta) return { kind: "ambiguous", reason: UNQUOTED_EXPANSION };
    if (!w.text.startsWith("--") || w.text.length < 3) {
      return { kind: "ambiguous", reason: `the argument ${w.text} is not a --flag value pair — run the close on its own` };
    }
    const eq = w.text.indexOf("=");
    // Last wins, matching the script's own flag parsing, where a repeated flag overwrites.
    if (eq >= 0) { flags.set(w.text.slice(2, eq), w.text.slice(eq + 1)); continue; }
    i++;
    if (i >= words.length) return { kind: "ambiguous", reason: `the flag ${w.text} has no value` };
    if (words[i].meta) return { kind: "ambiguous", reason: UNQUOTED_EXPANSION };
    flags.set(w.text.slice(2), words[i].text);
  }
  if (flags.get("state") !== "closed") return { kind: "other" };
  // No GH_REPO fallback: scripts/github-op.ts requires --repo and does not
  // read the environment, so inheriting one here would vet a repository the
  // command is not going to touch.
  const repo = validSlug(flags.get("repo"));
  if (!repo) return { kind: "ambiguous", reason: "github-op needs a literal --repo owner/name so the close can be checked" };
  const issue = flags.get("issue");
  if (!issue || !/^\d+$/.test(issue)) {
    return { kind: "ambiguous", reason: "the --issue value is not a literal number — pass it literally so it can be checked" };
  }
  return { kind: "close", issue: asInteger(issue), repo, explicitRepo: true };
}

/** The text with each balanced `${…}` and `$(…)` span (and backtick pair) replaced by one NUL: the spans may hold any `/`. */
function withoutExpansionSpans(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "$" && (text[i + 1] === "{" || text[i + 1] === "(")) {
      let depth = 0;
      let j = i + 1;
      for (; j < text.length; j++) {
        if (text[j] === "{" || text[j] === "(") depth++;
        else if (text[j] === "}" || text[j] === ")") { depth--; if (depth === 0) break; }
      }
      out += "\0";
      i = j;
      continue;
    }
    if (c === "`") {
      const j = text.indexOf("`", i + 1);
      out += "\0";
      if (j < 0) break;
      i = j;
      continue;
    }
    out += c;
  }
  return out;
}

/** The word is github-op's script, or an expansion in its place: `bun scripts/$S issue-update` (#4135). */
function isOpScript(words: ShellWord[], i: number): boolean {
  // #4810: a `~` or a `$DIR/` ahead of a literal file name is a directory, not the script's name: `bun ~/s.ts ~/data vet` is no github-op.
  // A `${…}` or `$(…)` span is one unknown (its own `/` hides nothing), and a name with no extension (`$DIR/github-op`) is unknown too.
  const base = withoutExpansionSpans(words[i].text).split("/").pop() ?? "";
  const nameIsExpansion = /[$`\0*?[{]/.test(base) || !/\.[A-Za-z0-9]+$/.test(base);
  // The `issue-update` subcommand names github-op whatever the script is called (`bun ~/x.ts issue-update --state closed`).
  return words[i].text.endsWith("github-op.ts") || (words[i].meta && (words[i + 1]?.text === "issue-update" ||
    // Script and subcommand both expansions: only as an argument of a script runner.
    (nameIsExpansion && words[i + 1]?.meta === true && ["bun", "node", "tsx", "deno"].includes(baseOf(words[i - 1])))));
}

/**
 * A function definition read as the command its body begins with (#4728): `f() { ls "$1"` is `ls "$1"`, and the `{` that
 * opens the body is no command word. The forms `f() {`, `f () {`, `f(){`, `function f {` and `function f () {`, behind any
 * `then`, `{`, `do` or `else`. The rest of a one-line body is the next commands of the line, each read as it stands. A
 * name or a form this does not place (`$f() {`, a quoted name) is no definition and is read word for word, as before.
 */
function functionDefinition(words: ShellWord[]): { name: string; body: ShellWord[] } | null {
  let i = 0;
  while (i < words.length && !words[i].quoted && SHELL_KEYWORDS.has(words[i].text)) i++;
  let keyword = false;
  if (!words[i]?.quoted && words[i]?.text === "function") { keyword = true; i++; }
  const head = words[i];
  if (!head || head.quoted) return null;
  // bash accepts nearly any word as a name (`f/g() { ...; }`): all but what the shell reads as an operator or an expansion.
  const NAME = "([^\\s()<>|&;$`'\"\\\\]+)";
  let name: string;
  let rest: string; // what follows the parentheses inside the same word
  let next: number;
  const glued = head.text.match(new RegExp(`^${NAME}\\(\\)(.*)$`, "s"));
  const bare = head.text.match(new RegExp(`^${NAME}$`));
  if (glued) {
    [, name, rest] = glued;
    next = i + 1;
  } else if (bare) {
    name = bare[1];
    const a = words[i + 1];
    const parens = a && !a.quoted ? a.text.match(/^\(\s*\)(.*)$/s) : null;
    if (parens) { rest = parens[1]; next = i + 2; }
    else if (a && !a.quoted && a.text === "(" && !words[i + 2]?.quoted && /^\)/.test(words[i + 2]?.text ?? "")) { rest = words[i + 2].text.slice(1); next = i + 3; }
    else if (keyword) { rest = ""; next = i + 1; }
    else return null;
  } else return null;
  // The body's opening: a `{` glued to the parentheses, or a word of its own.
  const body = words.slice(next);
  if (rest !== "" && rest !== "{") body.unshift(withText(head, rest));
  else if (rest === "" && body[0]?.text === "{" && !body[0].quoted) body.shift();
  return { name, body: body.filter(w => w.text !== "" || w.quoted) };
}

/**
 * Round 6 allow-list (#4728): a line's function definitions are read as their body's command only when every occurrence of each
 * defined name is a plain, unquoted command head (the definition's own, or a call at the head of a top-level command), and the line
 * holds no subshell, `$(...)` or backtick, no pipeline, no `eval` and no quoted command head. Anything else is not read as a
 * definition at all, so the line reads as it did on main.
 */
function definitionsAllowed(src: string, commands: ShellWord[][], substitutions = false): boolean {
  const defs = new Map<string, number>();
  for (const words of commands) {
    for (let d = functionDefinition(words); d; d = functionDefinition(d.body)) defs.set(d.name, (defs.get(d.name) ?? 0) + 1);
  }
  if (defs.size === 0) return true;
  // #4993: only wordsMentionClose (`substitutions`) follows a call inside `$( )` into its body; the other readers do not, so for them a `$(` leaves the definitions unread.
  if (BACKTICK_OR_OPERATOR_BRACE.test(src) || /\beval\b/.test(src) || (!substitutions && /\$\(/.test(src))) return false;
  const flatSrc = withoutSubstitutions(src);
  if (flatSrc === null) return false;
  // #4810 (row I): a line with no runner, wrapper, gh or eval word runs nothing a function could hide, so a pipe and a plain
  // `<( … )` / `>( … )` (no nesting) are read like any command's: `norm() { grep x "$1" | sort; }; diff <(norm a) <(norm b)`.
  // #5355: single-quoted text is data here: a jq program `'.|x'` holds the word `.` and a pipe, and is neither a sourcing dot nor a pipeline. Whatever runs text (`sh -c`, `eval`, a runner) is a word outside the quotes and is still read.
  const unquoted = blankSingleQuoted(src);
  const words = unquoted.split(/[^\w.\/-]+/);
  const inert = !words.some(w => RUNNERS.has(w) || WRAPPERS.has(w) || w === "gh" || w === "exec" || w === "eval");
  // An unread header would make a function name the head of an expansion, which reads as an unreadable word.
  if (!inert && /(^|[^|])\|(?!\|)/.test(unquoted)) return false;
  // A body that runs an expansion (`f() { $1; }; cat <(f $X)`) runs what its caller passes: a call inside `<( )` is not followed, so that line stays unread.
  if (inert && commands.some(ws => { for (let d = functionDefinition(ws); d; d = functionDefinition(d.body)) { if (d.body[callHead(d.body)]?.meta) return true; } return false; })) return false;
  // Parentheses other than the empty pair a definition spells are a subshell or a grouping.
  const parens = inert ? flatSrc.replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, "''").replace(/[<>]\([^()]*\)/g, " ") : flatSrc;
  if (/[()]/.test(parens.replace(/\(\s*\)/g, ""))) return false;
  for (const words of commands) {
    const at = callHead(words);
    if (words[at]?.quoted) return false;
    // A definition's body is the command its definition ends on.
    let end = words;
    let heads = 0;
    const names: string[] = [];
    for (let d = functionDefinition(end); d; d = functionDefinition(end)) { names.push(d.name); end = d.body; heads++; }
    const tail = end === words ? at : callHead(end);
    if (end[tail]?.quoted) return false;
    const called = end[tail]?.text;
    for (const name of defs.keys()) {
      const seen = words.filter(w => w.text === name || w.text.startsWith(`${name}(`)).length;
      const own = names.filter(n => n === name).length + (called === name && !end[tail].meta ? 1 : 0);
      if (seen > own) return false;
    }
  }
  return true;
}

/** The index of the word a simple command runs: past its leading assignments, redirections, `time` and shell keywords. */
function callHead(words: ShellWord[]): number {
  let i = 0;
  for (; i < words.length; i++) {
    const w = words[i];
    if (w.quoted) break;
    if (REDIRECT.test(w.text)) { if (REDIRECT_NEEDS_TARGET.test(w.text)) i++; continue; }
    // `time -p f`, `time -- f`: time's own flags are not the command.
    if (w.text === "time") { while (words[i + 1] && !words[i + 1].quoted && words[i + 1].text.startsWith("-")) i++; continue; }
    if (ASSIGNMENT.test(w.text) || SHELL_KEYWORDS.has(w.text)) continue;
    break;
  }
  return i;
}

/** Each name a command line defines as a function, with the command its body begins with. Nested definitions count. */
function definedFunctions(commands: ShellWord[][]): Map<string, ShellWord[]> {
  const funcs = new Map<string, ShellWord[]>();
  commands.forEach((words, at) => {
    for (let d = functionDefinition(words); d; d = functionDefinition(d.body)) {
      let body = d.body;
      // The body opens on the next line (`f()` or `function f` alone, then `{ gh; }`): the next command is where it begins.
      // A `{` alone on its line leaves the body to the command after it.
      for (let n = at + 1; !body.length && commands[n]; n++) {
        body = commands[n].slice();
        while (body[0]?.text === "{" && !body[0].quoted) body.shift();
      }
      // A name defined twice: a call before the redefinition runs the earlier body, so each is kept (#4728).
      const earlier = funcs.get(d.name);
      if (earlier) { let k = 0; while (funcs.has(`${d.name}\u0000${k}`)) k++; funcs.set(`${d.name}\u0000${k}`, earlier); }
      funcs.set(d.name, body);
    }
  });
  return funcs;
}

/**
 * A call of a function the line defines, read as its body followed by its arguments, so a close that the
 * arguments complete (`f() { gh; }; f issue close 5`) is spelled in the words. A body that hands its
 * arguments on (an expansion as head, a wrapper or a runner) runs them: each suffix of the arguments is
 * a command too, which finds a close at a later argument (`f -x gh issue $V 5`). A function called from a
 * body is expanded in turn, once each.
 */
function functionCalls(words: ShellWord[], funcs: Map<string, ShellWord[]>, seenIn: ReadonlySet<string> = new Set()): ShellWord[][] {
  const out: ShellWord[][] = [];
  const seen = new Set(seenIn);
  let cur = words;
  for (;;) {
    const at = callHead(cur);
    const name = cur[at]?.text;
    const body = name !== undefined ? funcs.get(name) : undefined;
    if (!body || seen.has(name)) break;
    seen.add(name);
    const args = cur.slice(at + 1);
    // A name defined twice on the line: a call before the redefinition runs the earlier body, so each is read.
    for (let k = 0; funcs.has(`${name}\u0000${k}`); k++) {
      out.push(...functionCalls([...cur.slice(0, at), ...funcs.get(`${name}\u0000${k}`)!, ...args], funcs, seen).concat([[...funcs.get(`${name}\u0000${k}`)!, ...args]]));
    }
    const head = body.find(w => !ASSIGNMENT.test(w.text));
    if (head && (head.meta || WRAPPERS.has(baseOf(head)) || RUNNERS.has(baseOf(head)))) {
      for (let k = 0; k < args.length; k++) out.push(args.slice(k));
    }
    cur = [...body, ...args];
    out.push(cur);
  }
  return out;
}

/** #5079: whether `text` reads back as the one word it is (an unquoted `${l%% *}`), so reading it again as a string finds nothing new and would never end. */
function readsAsOneWord(text: string): boolean {
  const read = tokenizeShell(text, true);
  return read?.length === 1 && read[0].length === 1 && read[0][0].text === text;
}

/**
 * #5355: the tokenizer cuts a command at a pipe inside a `$( )`, so `echo $(echo a | bc) $(wc x)` reads as `echo $(echo a` and `bc) $(wc x)`: the second begins with the
 * word that closes the substitution (`bc)`), which reads as a command head that could spell gh, followed by an expansion. When the substitution was opened in
 * an argument of a plain print or read command (`PLAIN_HEADS`), that word is the end of the inner pipeline and the words after it are the plain command's own arguments:
 * the closing word is read as the plain name it spells. A substitution opened as the head, in an assignment, or under a wrapper or runner is left as it was.
 */
function withoutPipeClosers(commands: ShellWord[][]): ShellWord[][] {
  const open: boolean[] = [];
  return commands.map(words => {
    const headAt = words.findIndex(w => !ASSIGNMENT.test(w.text));
    const plain = headAt >= 0 && !words[headAt].meta && !words[headAt].quoted && PLAIN_HEADS.test(words[headAt].text);
    let neutral = false;
    words.forEach((w, i) => {
      for (let p = w.parens; p > 0; p--) open.push(plain && i > headAt);
      for (let p = w.parens; p < 0; p++) { const argument = open.pop(); if (i === 0 && p === w.parens && argument) neutral = true; }
    });
    // A bare `$name` after the closer stays read as a possible command head (#5297 pins `echo $(a | sort) $G $V 5`): only substitutions and literals follow a neutral closer.
    return neutral && /^[^$`()\s]*\)$/.test(words[0].text) && !words.slice(1).some(w => !w.quoted && /^\$[\w{@*#?!$-]/.test(w.text)) ? [{ ...words[0], text: words[0].text.replace(/\)$/, ""), meta: false }, ...words.slice(1)] : words;
  });
}

/** Whether any command, or any multi-word string argument inside one, spells a close once its quotes are gone. */
function wordsMentionClose(src: string, depth: number, runs = true, skip?: (words: ShellWord[]) => boolean, outer?: Map<string, ShellWord[]>): boolean {
  src = withoutFormatTemplates(src);
  const commands = withoutPipeClosers(tokenizeShell(src, true) ?? []);
  const readDefs = definitionsAllowed(src, commands, true);
  const funcs = new Map([...(outer ?? []), ...(readDefs ? definedFunctions(commands) : [])]);
  for (const raw of commands) {
    // A definition is read as its body's first command; a call of one, as that body with its arguments.
    let words = raw;
    if (readDefs) for (let d = functionDefinition(words); d; d = functionDefinition(words)) words = d.body;
    const calls = words === raw && funcs.size ? functionCalls(raw, funcs) : [];
    for (const call of calls) if (commandMentionsClose(call, runs, depth, true, funcs)) return true;
    // #4993: inside a `$( )` a call of a function whose body runs its arguments (`G() { bash -c "$@"; }; B=$(G x)`) runs what it is given: a mention.
    if (outer && calls.some(c => runsItsArguments(c, src))) return true;
    if (skip?.(words)) continue;
    if (commandMentionsClose(words, runs, depth, true, funcs)) return true;
    // A string argument is a command only to a command that runs it. `echo`,
    // `sed` or `jq` holding `"$(date) hello world"` runs nothing, and reading
    // its first word as a command head refused ordinary commands (#4617).
    // A call of a function whose body runs what it is given is such a command.
    const inner = runs && (runsItsArguments(words, src) || calls.some(c => runsItsArguments(c, src)));
    if (!inner) {
      // Still read for a literal close spelled inside, never for an expansion head.
      if (words.some(w => /\s/.test(w.text) && !readsAsOneWord(w.text) && wordsMentionClose(w.text, depth + 1, false))) return true;
      continue;
    }
    // Past the depth collectCloses reads, a string that holds a command is not
    // read at all: treat it as a mention, so the caller refuses it.
    if (words.some(w => /\s/.test(w.text) && (readsAsOneWord(w.text) ? (!w.quoted && w.text.startsWith("${") && words.some((x, k) => x.text === "eval" || (SHELLS.has(x.text) && words.slice(k + 1).some(y => y.text === "-c")))) || wordsMentionClose(w.text.replace(/\$\{|\}/g, " "), depth + 1, true) : depth >= 3 || wordsMentionClose(w.text, depth + 1, true)))) return true;
  }
  return false;
}

/**
 * Commands that run a string argument as a command. Wrappers that only pass a
 * command on (`env`, `time`, `sudo`, `nice`, `timeout`, `builtin`, `command`)
 * are not here: `sudo git commit -m "$(date) $USER fix"` runs git, which runs
 * no string. A runner behind a wrapper or a shell keyword (`then bash -c ...`,
 * `builtin eval ...`) is still found, because every word is looked at, not
 * only the head.
 */
const RUNNERS = new Set([...SHELLS, "eval", "source", ".", "trap", "busybox", "docker", "podman", "kubectl", "watch", "ssh", "su", "sg",
  "script", "chroot", "runuser", "at", "unshare", "nsenter", "strace", "taskset", "parallel", "xargs"]);
/**
 * #5062: a word of the line that may run text handed to it, quoted or not: a shell or runner, a wrapper, an
 * interpreter (`perl -e`, `python -c`, `awk` and `git`/`gh` aliases reach `sh -c`) or an eval flag. A backtick
 * inside single quotes is text only on a line with none of them; `perl -e 'system("gh issue cl`echo ose` 5")'`
 * runs it, and reading it as text would step the guard aside for a computed close.
 */
const TEXT_RUNNERS = new Set([...RUNNERS, "sudo", "doas", "env", "timeout", "nice", "ionice", "setsid", "stdbuf", "chrt", "flock",
  "unbuffer", "caffeinate", "perl", "python", "python2", "python3", "node", "nodejs", "deno", "ruby", "php", "awk", "gawk", "mawk",
  "nawk", "lua", "osascript", "git", "alias", "sed", "find", "tclsh", "expect", "make", "ex", "vim", "vi", "m4", "jq", "tsx", "ts-node"]);
function mayRunQuotedText(commands: ShellWord[][]): boolean {
  return commands.some(words => words.some(w => TEXT_RUNNERS.has(baseOf(w)) || /^(?:-e|-p|--eval|--print)$/.test(w.text)));
}

function runsItsArguments(words: ShellWord[], src: string): boolean {
  if (words.find(w => !ASSIGNMENT.test(w.text) && !isBareBrace(w))?.meta) return true;
  if (runsAScriptFile(words, src)) return false;
  return words.some((w, i) => !w.meta && RUNNERS.has(w.text.split("/").pop() ?? "") && !isJqVariableName(words, i));
}
/** #4933: `jq --arg at "$now" …` names a variable `at`. The word after a jq name flag is a name, never the scheduling command or another runner. */
const JQ_NAME_FLAGS = new Set(["--arg", "--argjson", "--slurpfile", "--rawfile"]);
function isJqVariableName(words: ShellWord[], i: number): boolean {
  const h = words.findIndex(w => !ASSIGNMENT.test(w.text));
  const head = words[h];
  return h >= 0 && i > h && !head.meta && !head.quoted && head.text.split("/").pop() === "jq" && JQ_NAME_FLAGS.has(words[i - 1].text);
}

/** A substitution that only reads: `$(cat ~/log)`, `$(date -u +%H)`. It builds no text, so what it prints is a file's or a clock's, never this line's. */
const PLAIN_READ_SUBST = /\$\((?:cat|head|tail|wc|date|pwd|basename|dirname)(?: +[\w.\/~+%:=,@-]+)*\)/g;

/** A redirect to a file other than /dev/null, or a `tee`: the line writes a file. */
const LINE_WRITES = /(?:^|[^>&\d]|&(?=>))\d*>>?[ \t]*(?![ \t&]|\/dev\/null)\S|\btee\b/;

/** An argument that holds no expansion but a plain read, and no `gh` or `issue` word a script could run (`eval "$1"`). */
function inertArgument(w: ShellWord, src: string): boolean {
  // A plain read is data because what the file holds was not written by this line: a line that writes a file (`> f`, `tee`) may have written it.
  const rest = w.text.replace(PLAIN_READ_SUBST, "");
  if (rest !== w.text && LINE_WRITES.test(src)) return false;
  return !/[$`]/.test(rest) && !/\b(?:gh|issue)\b/i.test(w.text);
}

/**
 * #4859: `bash post.sh o/r "$(cat log)" body.md` runs the file `post.sh` and hands it three arguments. The script reads
 * them as data, unless it runs one (`eval "$1"`), which one command line cannot show. So an argument is data only when
 * it builds no text: a literal, or a plain read of a file (what the file holds was not written by this line). An
 * argument with any other expansion (`"gh issue $V 5"`, `"$(printf 'g%s' h)"`, `$G`) is read as before, as is a
 * shell given `-c`, `-s`, an option before its script, or another runner word.
 */
function runsAScriptFile(words: ShellWord[], src: string): boolean {
  const h = words.findIndex(w => !ASSIGNMENT.test(w.text));
  const head = words[h];
  if (!head || head.meta || head.quoted || !SHELLS.has(baseOf(head))) return false;
  const rest = words.slice(h + 1);
  if (rest.some(w => /^-[a-zA-Z]*[cs]|^--(?:command|rcfile|init-file)/.test(w.text) || RUNNERS.has(baseOf(w)) && !w.meta)) return false;
  const script = scriptOperand(rest);
  if (!script || (script.meta && !homePath(script.text)) || /^[-+]/.test(script.text) || rest.indexOf(script) !== rest.findIndex(w => !/^-/.test(w.text))) return false;
  return rest.slice(rest.indexOf(script) + 1).every(w => inertArgument(w, src));
}


/**
 * #4933: the bodies of the `$( )` inside one `$(( … ))`, or null when the text is anything else: it must be exactly one
 * arithmetic expansion (its `((` closing on adjacent `))` at the end of the text), and no body may hold a backtick or a
 * `$(` of its own. A text that is not that shape is read as before.
 */
function arithmeticSubstitutions(text: string): string[] | null {
  if (!text.startsWith("$((") || /`/.test(text)) return null;
  const subs: string[] = [];
  const open: number[] = [];
  let quote = "";
  let subStart = -1;
  let innerClosed = -1;
  for (let i = 1; i < text.length; i++) {
    const ch = text[i];
    if (quote === "'") { if (ch === "'") quote = ""; continue; }
    if (ch === "\\") { i++; continue; }
    if (quote === '"') { if (ch === '"') quote = ""; continue; }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (ch === "(") {
      // Inside a body, a `$(` is a second level this reader does not follow.
      if (open.length >= 3 && text[i - 1] === "$") return null;
      if (open.length === 2 && text[i - 1] === "$") subStart = i;
      open.push(i);
    } else if (ch === ")") {
      const from = open.pop();
      if (from === undefined) return null;
      if (from === subStart && open.length === 2) { subs.push(text.slice(from + 1, i)); subStart = -1; }
      if (from === 2) innerClosed = i;
      if (open.length === 0) return i === text.length - 1 && innerClosed === i - 1 ? subs : null;
    }
  }
  return null;
}

/**
 * The words of a simple command that are the command itself (#4662). The
 * tokenizer does not group `$(...)` or `(...)`, so `L=$(cat x)` arrives as the
 * words `L=$(cat` and `x)`, and `(echo hi)` as `(echo` and `hi)`. Read as a
 * command head, the first is an expansion and the second an expansion argument,
 * which refused commands that name no issue verb. Leading assignments, with any
 * substitution they open, are not the command; a subshell's parentheses are not
 * part of its words. Everything after the head is still read word for word.
 */
function headCommands(words: ShellWord[]): ShellWord[][] {
  // #5075: a subshell's own bare `(` and `)` (`( h=$(date) )`) are not the command either: the assignment inside it leads.
  if (words.length > 1 && !words[0].quoted && words[0].text === "(" && ASSIGNMENT.test(words[1].text)) {
    let e = words.length;
    while (e > 2 && !words[e - 1].quoted && words[e - 1].text === ")") e--;
    return headCommands(words.slice(1, e));
  }
  // Each leading assignment's own substitution body is a command too, read as
  // one: `A=$(gh issue $V 23)` runs gh. Only an unquoted `$(` opens one.
  const bodies: ShellWord[][] = [];
  let unreadable = false;
  let i = 0;
  while (i < words.length && ASSIGNMENT.test(words[i].text)) {
    const w = words[i++];
    // `open` is where the tokenizer saw the shell open a substitution, quoted
    // with double quotes or not; `parens` counts only the parentheses the shell
    // reads as grouping, so a quoted `(` never keeps a body open.
    // A backtick, or a substitution inside a substitution, is not read: the
    // head check refuses it, as it did before this change (`unreadable`).
    // An idle one (`X=\`date\``: a plain read command, no close) is no refusal:
    // it read none before this change.
    // #5062: a backtick inside single quotes is text (`tick` is unset), not a substitution.
    if (w.tick) {
      let text = w.text;
      while ((text.match(/`/g) ?? []).length % 2 === 1 && i < words.length) text += " " + words[i++].text;
      if (!idleBacktickAssignment(text)) unreadable = true;
      continue;
    }
    if (w.open < 0) continue;
    // #4933: an assignment of `$(( … ))` runs only the `$( )` bodies inside the arithmetic: each is a command read as one.
    if (w.text.startsWith("$((", w.open)) {
      let text = w.text.slice(w.open);
      let depth = w.parens;
      let j = i;
      while (depth > 0 && j < words.length) { depth += words[j].parens; text += " " + words[j++].text; }
      const subs = depth <= 0 ? arithmeticSubstitutions(text) : null;
      if (subs) {
        for (const sub of subs) for (const cmd of tokenizeShell(sub, true) ?? []) bodies.push(cmd);
        i = j;
        continue;
      }
    }
    let depth = w.parens;
    if (depth <= 0) {
      // The whole substitution sits in this one word (`L="$(gh issue $V 23)"`):
      // its text is a command line, read as one.
      // #5313: a word may hold several in a row (`d="B_$(a)_$(b)"`): each body is a command of its own, and a body that holds another substitution is unreadable.
      for (let at = w.open; at >= 0;) {
        const end = closingParen(w.text, at + 1);
        const inner = (end < 0 ? w.text.slice(at + 2) : w.text.slice(at + 2, end)).replace(/\)\s*$/, "");
        // A backtick inside `$(( ))` still runs, so it is read on the text before the arithmetic is cut.
        if (/`|\$\(/.test(withoutRevisionSubstitutions(withoutArithmetic(inner))) && !ghApiRead(withoutArithmetic(inner))) unreadable = true; // #5207, #5355
        for (const cmd of tokenizeShell(inner, true) ?? []) bodies.push(cmd);
        at = end < 0 ? -1 : w.text.indexOf("$(", end + 1);
      }
      continue;
    }
    if (w.text.indexOf("$(", w.open + 2) >= 0) unreadable = true;
    const body: ShellWord[] = [withText(w, w.text.slice(w.open + 2))];
    let cur: ShellWord | undefined;
    while ((cur = words[i++])) {
      const before = depth;
      depth += cur.parens;
      // #5355: a word that closes the substitution at exactly zero gives up only the parentheses it owed (`"…$((2+1)))"` keeps its own `))`).
      if (depth <= 0) { body.push(unparen(cur, depth === 0 && before > 0 ? new RegExp(`\\){${before}}$`) : /\)+$/)); break; }
      body.push(cur);
    }
    // A quoted word keeps its quotes (the tokenizer took them off), so a `&`, `|` or `?` inside one is not read as an operator or a glob by `ghApiRead`.
    const rawBodyText = body.map(b => b.quoted ? `"${b.text.replace(/(["\\])/g, "\\$1")}"` : b.text).join(" ");
    const bodyText = withoutArithmetic(rawBodyText);
    if ((rawBodyText.includes("`") || /\$\(/.test(withoutRevisionSubstitutions(bodyText))) && !ghApiRead(bodyText)) unreadable = true; // #5207, #5355
    bodies.push(body.filter(b => b.text !== "" || b.quoted));
  }
  // Two expansion words read as an expansion head and noun: the caller refuses.
  if (unreadable) bodies.push([{ text: "$X", meta: true, quoted: false, parens: 0, open: -1 }, { text: "$X", meta: true, quoted: false, parens: 0, open: -1 }]);
  return [commandProper(words.slice(i)), ...bodies];
}

/**
 * #4794: one command that is a `gh api` call with no method flag and no field flag,
 * whatever its path holds, with nothing inside it that mentions a close. gh sends a
 * GET unless a method, a field or `--input` is given, so the call writes nothing:
 * its nested substitution (`issues/$(cat n)`) no longer makes the head unreadable.
 */
const GH_API_WRITE = /^(?:-[a-zA-Z]*[XfF]|--(?:method|field|raw-field|input)(?:=|$))/;
function ghApiRead(text: string): boolean {
  if (/`/.test(text) || CLOSE_INVOCATION.test(text) || /\beval\b/.test(text)) return false;
  // Each nested `$( )` body must be plain read commands holding no close; its text is then stood in for by one word.
  let flat = "";
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== "$" || text[i + 1] !== "(") { flat += text[i]; continue; }
    let depth = 0;
    let end = -1;
    for (let j = i + 1; j < text.length && end < 0; j++) {
      if (text[j] === "(") depth++;
      else if (text[j] === ")" && --depth === 0) end = j;
    }
    // A substitution that is a whole word (or starts one) could expand to `-X DELETE`: only one inside a path is read.
    // One unquoted in a path still word-splits, as an unquoted `$VAR` mid-word already does here: this guard stops accidents, not a file built to carry flags.
    if (end < 0 || i === 0 || /[\s"'=]/.test(text[i - 1])) return false;
    const body = text.slice(i + 2, end);
    // #5355: a nested `gh api` read (`page=$(( ($(gh api …/issues/N --jq .comments)-1)/100+1 ))`) is as plain a read as `cat`.
    if (!(onlyReadCommands(body) || ghApiRead(body)) || CLOSE_INVOCATION.test(body) || wordsMentionClose(body, 0)) return false;
    flat += "X";
    i = end;
  }
  // A variable expansion left in the line (`${F}`, `x$F`) could carry `-X PATCH`: not read.
  if (/\$[A-Za-z_{@*#?0-9]/.test(flat)) return false;
  const commands = tokenizeShell(flat, true) ?? [];
  if (commands.length !== 1) return false;
  const cmd = ghCommand(commands[0]);
  if (!cmd || cmd[1]?.text !== "api" || cmd[1].meta) return false;
  // An argument that is wholly an expansion could be `-X DELETE` or `-f state=closed`: not read.
  if (cmd.slice(2).some(w => GH_API_WRITE.test(w.text) || (w.meta && /^[$`]/.test(w.text)))) return false;
  return !wordsMentionClose(flat, 0);
}

/** `NAME=\`cmd\`` or `NAME="\`cmd\`"` whose body is plain read commands holding no close and no expansion. */
function idleBacktickAssignment(text: string): boolean {
  const m = text.match(/^([A-Za-z_][A-Za-z0-9_]*)=("?)`([^`"'$\\]*)`\2$/);
  if (!m || EFFECTIVE_VARS.test(m[1])) return false;
  const inner = m[3];
  return !(CLOSE_INVOCATION.test(inner) || wordsMentionClose(inner, 0) || /\beval\b/.test(inner)) && onlyReadCommands(inner);
}

function commandProper(out: ShellWord[]): ShellWord[] {
  let subshell = false;
  while (out.length && /^\(+$/.test(out[0].text)) { out.shift(); subshell = true; }
  if (out.length && /^\(+/.test(out[0].text)) {
    subshell = true;
    out[0] = unparen(out[0], /^\(+/);
  }
  if (subshell && out.length && /\)+$/.test(out[out.length - 1].text)) {
    out[out.length - 1] = unparen(out[out.length - 1], /\)+$/);
  }
  return out.filter(w => w.text !== "" || w.quoted);
}

/** A word with the parentheses `strip` matches taken off; still an expansion only if what is left spells one. */
function unparen(w: ShellWord, strip: RegExp): ShellWord {
  return withText(w, w.text.replace(strip, ""));
}

/** The same word with other text: an expansion only if the text left still spells one. */
function withText(w: ShellWord, text: string): ShellWord {
  return { ...w, text, meta: w.meta && (w.quoted || /[$`*?[{]|^[~#]/.test(text)) };
}

/**
 * Whether one command's words spell a close: the verb read from the words, or
 * a verb the shell expands (`$X$Y issue close`), which no text pattern can
 * place and which is therefore refused rather than stepped past.
 */
function commandMentionsClose(words: ShellWord[], headRuns = true, depth = 0, textual = true, funcs?: Map<string, ShellWord[]>): boolean {
  if (textual && CLOSE_INVOCATION.test(words.map(w => w.text).join(" "))) return true;
  const texts = words.map(w => w.text);
  // A runner's own arguments, unquoted, are a command too (`ssh h gh issue $V 5`): read each suffix after a runner.
  // A quoted word is a runner only as the command's head (`"eval" gh issue $V 5`, #4735): beyond it, it is an argument.
  const headAt = words.findIndex(w => !ASSIGNMENT.test(w.text));
  for (let k = 0; k < words.length - 1; k++) {
    if (words[k].meta || (words[k].quoted && k !== headAt) || !RUNNERS.has(words[k].text.split("/").pop() ?? "") || isJqVariableName(words, k)) continue;
    if (commandMentionsClose(words.slice(k + 1), headRuns, depth, textual, funcs)) return true;
  }
  // A substitution inside a word, double-quoted or not, runs: its body is a
  // command line, read as one, so a close spelled with quotes inside it
  // (`"$(gh issue c''lose 23)"`) is found. The body is shorter than the word.
  for (const w of words) {
    if (!w.meta) continue;
    const at = w.open >= 0 ? w.open + 2 : w.text.indexOf("`") + 1;
    if (at <= 0 || !/\$\(|`/.test(w.text)) continue;
    // #5355: an arithmetic `$(( … ))` is read as its expression, cut at its own `))`: the word's last `)` may close an outer `$( )` instead.
    const arithEnd = w.open >= 0 && w.text.startsWith("$((", w.open) ? closingParen(w.text, w.open + 1) : -1;
    const arith = arithEnd > 0 && w.text[arithEnd - 1] === ")" && closingParen(w.text, w.open + 2) === arithEnd - 1;
    const body = arith ? w.text.slice(w.open + 3, arithEnd - 1) : w.open >= 0 ? w.text.slice(at).replace(/\)\s*$/, "") : w.text.slice(at).replace(/`.*$/s, "");
    if (depth >= 4 || wordsMentionClose(body, depth + 1, true, undefined, funcs)) return true;
  }
  if (words.some(w => w.meta) && texts.includes("issue") && texts.includes("close")) return true;
  // gh's noun slot an expansion (`gh iss$X close 23`, `$G $V 23`), or its verb
  // slot one after the noun `issue` (`gh issue $V 23`): flags before them are
  // stepped over, so `gh --repo a/b $V 23` is read too. A command word that is
  // an expansion and no path (`$G`) may be gh itself.
  for (const cmd of headCommands(words).flatMap(wrappedCommands)) {
    const head = cmd[0]?.text ?? "";
    // A path-qualified head counts when its basename is the expansion (`/usr/bin/$G`).
    const headBase = head.split("/").pop() ?? "";
    if (headRuns && (headBase === "gh" || (couldSpellCommandName(cmd[0]) && (!head.includes("/") || /[$`]/.test(headBase))))) {
      let noun: string | undefined;
      // An expansion head may be `gh issue` or `gh issue close` (#4716): a tail
      // that spells gh's own flags reads as gh's (`$X 5 --repo o/r`). `$EDITOR 5`
      // and `$CC -c x.c` carry none of them (`-c` and `-r` are everyone's).
      // The first tail word that is no flag and no flag's value must be gh's close argument (a number, `close`, an issue URL): `$GH pr list --repo o/r` and `$LS -R src/lib` are not.
      if (cmd[0]?.meta && cmd.some((w, k) => k > 0 && !w.meta && (/^--(?:repo|reason|comment)(?:=|$)/.test(w.text)
        || (w.text === "-R" && /^[\w.-]+\/[\w.-]+$/.test(cmd[k + 1]?.text ?? ""))))) {
        let k = 1;
        while (k < cmd.length && (/^-/.test(cmd[k].text))) k += /^(?:--(?:repo|reason|comment)|-R|-c|-r)$/.test(cmd[k].text) ? 2 : 1;
        if (k < cmd.length && /^(?:#?\d+|close|https?:\/\/\S+\/issues\/\d+)$/.test(cmd[k].text)) return true;
      }
      // A head that is a lookup of gh itself (`$(which gh) issue list`, `$(command -v gh)`) runs to the word that closes it; those words are its body, no arguments. Any other substitution head stays read as before (`$(cat x)`, `$(python3 gen.py) 5`).
      let first = 1;
      if (cmd[0]?.meta && cmd[0].parens > 0 && /^\$\((?:which|command)$/.test(cmd[0].text)) {
        let depth = cmd[0].parens;
        let end = 1;
        while (depth > 0 && end < cmd.length) depth += cmd[end++].parens;
        const body = [cmd[0].text.slice(2), ...cmd.slice(1, end).map(w => w.text.replace(/\)$/, ""))];
        if (depth === 0 && /^(?:which gh|command -v gh)$/.test(body.join(" "))) first = end;
      }
      for (let i = first; i < cmd.length; i++) {
        const f = readGhFlag(cmd, i);
        if (f === "help" || (f && "bad" in f)) continue;
        if (f) { i = f.next; continue; }
        if (noun === undefined) {
          if (cmd[i].meta) return true;
          noun = cmd[i].text;
          // `$X close 5`: the verb sits in the noun slot after an expansion head.
          if (cmd[0]?.meta && noun === "close") return true;
          continue;
        }
        if (noun === "issue" && cmd[i].meta) return true;
        break;
      }
    }
  }
  // github-op's --state (or any value) supplied by an expansion, quoted or not.
  // The subcommand slot an expansion (`github-op.ts $SUB --state closed`) is read too.
  return words.some((_, i) => isOpScript(words, i) && (words[i + 1]?.meta === true || (texts.includes("issue-update") && words.some(w => w.meta))));
}

/**
 * #4716: one coarse rule for a close built as text and run. The detector reads
 * what is typed; `printf 'gh iss%s close 5' ue | sh` holds no `close` until the
 * shell runs it. A line reads `ambiguous` when it holds a print (`printf`,
 * `echo`, `print`, in a stage or a `$(`/backtick substitution) and, anywhere on
 * the same line, either a stage that runs text (`sh`, `bash`, `zsh`, `dash`,
 * `ksh`, `eval`, `source`, `.`; `xargs … sh` holds one) or a stage whose head
 * is an expansion (`$L`). No wrapper, redirect spelling or option value is read:
 * a rule needing `&>`, `-o` or a parenthesis count is the old method again.
 * No print on the line, no reading: `$(which gh) issue list`,
 * `eval "$(ssh-agent -s)"` and `cat file | sh` stay `none`.
 */
const PRINT_STAGE = /(?:^|[\s;&|(`{/\\'"])(?:printf|echo|print)(?=[\s;&|)`}'"]|$)/;
const TEXT_RUNNER = /(?:^|[\s;&|(`{/\\'"])(?:sh|bash|zsh|dash|ksh|ash|mksh|fish|csh|tcsh|yash|eval|source)(?=[\s;&|)`}'"]|$)/;
/** Where a command can begin: the heads a sourcing dot may follow (read by `sourcesWithDot`, a character walk, not one pattern). */
const DOT_HEAD = /(?:^|[;&|\n(`{]|\b(?:then|do|else|elif|if|while|until)\b)/g;
const ASSIGNMENT_WORD = /[A-Za-z_][A-Za-z0-9_]*=\S*/y;

/** Whether a command begins with `.` and a blank, after any blanks and `VAR=x` assignments (`X=1 . ./env.sh`). */
function sourcesWithDot(text: string): boolean {
  for (const m of text.matchAll(DOT_HEAD)) {
    let i = m.index + m[0].length;
    for (;;) {
      while (i < text.length && /\s/.test(text[i])) i++;
      ASSIGNMENT_WORD.lastIndex = i;
      const w = ASSIGNMENT_WORD.exec(text);
      if (!w || i + w[0].length >= text.length || !/\s/.test(text[i + w[0].length])) break;
      i += w[0].length;
    }
    if (text[i] === "." && i + 1 < text.length && /\s/.test(text[i + 1])) return true;
  }
  return false;
}

/** A stage's words with its leading assignments, and the substitution each opens, stepped over. */
function stageWords(text: string): ShellWord[] {
  return commandWords((tokenizeShell(text, true) ?? []).flat());
}

function commandWords(words: ShellWord[]): ShellWord[] {
  let i = 0;
  while (i < words.length && ASSIGNMENT.test(words[i].text)) {
    const w = words[i++];
    let depth = w.parens;
    while (depth > 0 && i < words.length) depth += words[i++].parens;
    let ticks = (w.text.match(/`/g) ?? []).length;
    while (ticks % 2 === 1 && i < words.length) ticks += (words[i++].text.match(/`/g) ?? []).length;
  }
  return commandProper(words.slice(i));
}

/**
 * #4794: the statements of a line that print to the terminal and nowhere else.
 * A statement is a command between `;`, `&&`, `||`, `&`, a newline or a pipe
 * (quotes and `$( )` do not split). One is inert when nothing reads its output:
 * not piped in or out, no redirect, no `-v`, no substitution, and its head is
 * `echo`, `printf` or `print`. `echo hi; bash ./x.sh` hands the shell no text, so
 * the echo says nothing about what the shell runs. A heredoc, or a group or loop
 * closed into a pipe or a redirect (`{ echo x; } | sh`), keeps every print.
 * Returns the line with the inert statements cut out.
 */
function withoutInertPrints(raw: string): string {
  return cutStatements(raw, (s, ctx) => {
    // #5405: a redirect to /dev/null or a descriptor (`2>&1`, `>&2`) sends the text to no file a shell could read.
    if (s.pipeBefore || s.pipeAfter || /[<>]/.test(s.bare.replace(/\d*>{1,2}\s*\/dev\/null|\d*>&\d+/g, ""))) return false;
    const { words, head, at } = ctx.read(s);
    if (!head || head.meta || head.quoted || !/^(?:echo|printf|print)$/.test(head.text)) return false;
    // `printf -v VAR` stores its output: a `-v` word, however quoted, and an expansion in the option position, could be one.
    if (words.slice(at + 1).some(w => /^-[a-zA-Z]*v/.test(w.text) && w.text !== "-")) return false;
    if (head.text !== "echo" && words[at + 1]?.meta) return false;
    if (!s.subst) return true;
    // A substitution in a print's text runs its body (`echo "n=$(wc -l < f)"`): the print is cut and the bodies stay on the line, to be read like any other command.
    const bodies = substitutionBodies(s.text);
    if (bodies === null) return false;
    // Both scanners end a `$( )` at the first `)` they see. A `case` pattern, a `#` comment, a `${x//)/}` or a heredoc holds a `)` that ends nothing, so the rest of the body would be read as print text and cut with it: keep the print.
    if (bodies.some(b => /#|\$\{|<<|(?:^|[^\w-])case(?![\w-])/.test(b))) return false;
    return bodies.join("; ");
  });
}

/**
 * #5405: a `print` in a text-processing program's own script (`perl -ne 'print unless …' f`, `awk '{print $1}'`) is that program's
 * output, not a shell print. A statement headed by one, whose output stays on the terminal or goes to pure filters (no file, no
 * substitution, no pipe to a shell: `outputStaysInert`), hands no text to a shell: it is cut out of the line.
 */
function withoutInterpreterPrints(raw: string): string {
  if (!/\bprint\b/.test(raw)) return raw;
  return cutStatements(raw, (s, ctx) => {
    const { head } = ctx.read(s);
    if (!head || head.meta || head.quoted || !/^(?:perl|awk|gawk)$/.test(head.text)) return false;
    const { words } = ctx.read(s);
    if (!programScriptIsPlainText(words.slice(1), head.text === "perl" ? "perl" : "awk")) return false;
    // A double-quoted script is expanded by the shell first: a `$name` or backtick in it is code this reading cannot see.
    if (s.text.split("\"").some((seg, k) => k % 2 === 1 && /[$`]/.test(seg))) return false;
    const out = outputStaysInert(s, ctx);
    return !!out && !out.writes;
  });
}

/** Words a plain text-filter script may use outside strings, regexes and variables: anything else (`system`, `readpipe`, `do`, `sysopen`, `symlink` …) is refused by name. */
const PLAIN_SCRIPT_WORDS = new Set(("print printf unless if else elsif while for foreach until and or not eq ne lt gt le ge x s tr y m split join length lc uc "
  + "lcfirst ucfirst substr index rindex sprintf chomp chop next last my BEGIN END NR NF FNR FS OFS ORS RS gsub sub match toupper tolower int").split(" "));

/**
 * #5405: the arguments of a perl or awk statement are a plain text filter when every option is a read-only one (`-n -p -l -a -e`, `-F x`,
 * `-v`), there is a script in quotes, and the script's words outside strings, regexes and variables are all on `PLAIN_SCRIPT_WORDS`. An
 * allowlist: a Perl builtin that runs a command or writes a file under a name the line then runs is refused because it is not listed.
 */
function programScriptIsPlainText(args: ShellWord[], program: string): boolean {
  let scripts = 0;
  for (const [k, w] of args.entries()) {
    if (/[>|`]/.test(w.text)) return false;
    if (!w.quoted) {
      if (/^-/.test(w.text) && !/^-(?:[nplaev]+|F(?:.|\/[^\/]*\/))$/.test(w.text)) return false;
      // An unquoted word right after an `-e` flag is perl's script, read by the shell's own splitting: only a quoted script is read here.
      if (k > 0 && !args[k - 1].quoted && /^-[nplaev]*e$/.test(args[k - 1].text)) return false;
      if (!/^[\w.\/~=:,+-]*$/.test(w.text)) return false;
      continue;
    }
    // A quoted word is perl's script only right after `-e`; any other is a file name, and a script file's text is not on the line.
    if (program === "perl" && !(k > 0 && !args[k - 1].quoted && /^-[nplaev]*e$/.test(args[k - 1].text))) return false;
    scripts++;
    const bare = scriptOutsideLiterals(w.text);
    if (bare === null || (bare.match(/[A-Za-z_]\w*/g) ?? []).some(t => !PLAIN_SCRIPT_WORDS.has(t))) return false;
  }
  return scripts > 0;
}

/** Text that runs code when perl builds a string or a regex: `@{[ … ]}`, `${\ … }`, `(?{ … })`. */
const CODE_IN_TEXT = /[@$]\{|\(\?\??\{/;

/** Words after which a `/` opens a regex rather than dividing. */
const REGEX_AFTER = new Set(["if", "unless", "and", "or", "not", "split", "while", "grep", "until", "print", "printf", "x", "eq", "ne", "lt", "gt", "le", "ge"]);

/**
 * #5405: a perl or awk script with its strings, regexes, `s///`, `tr///` and variables taken out, read left to right so a quote inside a
 * regex or a slash inside a string is never mistaken for the other. A `/` opens a regex only at the start, after `( ~ , ; { ! & |` or after
 * `if`, `unless`, `and` …; anywhere else it divides and stays in the text. Null when something is not closed, an `s///` carries an `e` flag
 * (it evals its replacement), or a regex holds a code block (`(?{`).
 */
function scriptOutsideLiterals(src: string): string | null {
  let out = "";
  let prev = "";
  let prevWord = "";
  const n = src.length;
  const skipTo = (from: number, close: string): number => {
    let j = from;
    while (j < n && src[j] !== close) j += src[j] === "\\" ? 2 : 1;
    return j >= n ? -1 : j;
  };
  const regexBody = (from: number): number => {
    const j = skipTo(from, "/");
    return j < 0 || CODE_IN_TEXT.test(src.slice(from, j)) ? -1 : j;
  };
  let i = 0;
  while (i < n) {
    const c = src[i];
    if (c === '"' || c === "'") {
      const j = skipTo(i + 1, c);
      if (j < 0 || (c === '"' && CODE_IN_TEXT.test(src.slice(i + 1, j)))) return null;
      i = j + 1; out += " "; prev = "s"; prevWord = "";
    } else if (c === "/") {
      if (prev === "" || "(~,;{!&|".includes(prev) || REGEX_AFTER.has(prevWord)) {
        const j = regexBody(i + 1);
        if (j < 0) return null;
        i = j + 1;
        while (/[a-z]/.test(src[i] ?? "")) i++;
        out += " "; prev = "r"; prevWord = "";
      } else { out += c; prev = c; prevWord = ""; i++; }
    } else if (/[$@%]/.test(c)) {
      i++;
      if (/[\w{]/.test(src[i] ?? "")) { if (src[i] === "{") return null; while (/\w/.test(src[i] ?? "")) i++; } else i++;
      out += " "; prev = "v"; prevWord = "";
    } else if (/[A-Za-z_]/.test(c)) {
      let j = i;
      while (/\w/.test(src[j] ?? "")) j++;
      const word = src.slice(i, j);
      if (/^(?:s|m|tr|y|q|qq|qw|qr)$/.test(word) && /[!{\[(<|#,:~^'"]/.test(src[j] ?? "")) return null;
      if ((word === "s" || word === "tr" || word === "y" || word === "m") && src[j] === "/") {
        let k = regexBody(j + 1);
        if (k < 0) return null;
        if (word !== "m") { const from = k + 1; k = skipTo(from, "/"); if (k < 0 || CODE_IN_TEXT.test(src.slice(from, k))) return null; }
        i = k + 1;
        const flags = /^[a-z]*/.exec(src.slice(i))![0];
        if (word === "s" && flags.includes("e")) return null;
        i += flags.length; out += " "; prev = "r"; prevWord = "";
      } else { out += ` ${word} `; i = j; prev = "w"; prevWord = word; }
    } else {
      out += c; i++;
      if (!/\s/.test(c)) { prev = c; prevWord = ""; }
    }
  }
  return out;
}

/**
 * #5405: `bash -c "script"` (or `sh`, `zsh`, after `nohup` or `setsid`) whose script is one literal string (no expansion but an escaped
 * `\$`, no backtick) and that takes no other argument than a discard (`> /dev/null 2>&1 &`), is read as the script itself:
 * what it prints, it prints on the line's own terms. Returns the line with each such wrapper replaced by its script.
 */
function withoutLiteralShellWrappers(raw: string): string {
  if (!/\b(?:bash|sh|zsh)\s+-[a-z]*c\s/.test(raw)) return raw;
  const wrapper = /(^|[;&|(\n])[ \t]{0,40}(?:(?:nohup|setsid)\s+){0,2}(?:bash|sh|zsh)\s+-c\s+("(?:[^"\\$`]|\\["\\$])*"|'[^']*')((?:\s+(?:\d*>\s*\/dev\/null|\d*>&\d+))*)(\s*&)?/g;
  // A shell outside the wrapper (`sh < $f`, `| bash`) may run what the line builds: the line is read as written.
  if (TEXT_RUNNER.test(raw.replace(wrapper, ":").replace(/["'\\]/g, ""))) return raw;
  return raw.replace(wrapper, (_all: string, lead: string, str: string, _discard: string, bg: string | undefined) => {
    const body = str[0] === '"' ? str.slice(1, -1).replace(/\\(["\\$])/g, "$1") : str.slice(1, -1);
    return `${lead}${body}${bg ?? ""}`;
  });
}

/**
 * The bodies of the command and process substitutions in `text`, outside single quotes, or null when one is not closed.
 * `$(( … ))` arithmetic is returned as a body too: read as a command line it is harmless.
 */
function substitutionBodies(text: string): string[] | null {
  const out: string[] = [];
  let quote = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote === "'") { if (c === "'") quote = ""; continue; }
    if (c === "\\") { i++; continue; }
    if (c === "`") {
      let j = i + 1;
      while (j < text.length && text[j] !== "`") j += text[j] === "\\" ? 2 : 1;
      if (j >= text.length) return null;
      out.push(text.slice(i + 1, j).replace(/\\`/g, "`"));
      i = j;
      continue;
    }
    if ((c === "$" || (quote === "" && (c === "<" || c === ">"))) && text[i + 1] === "(") {
      let depth = 1;
      let q = "";
      let j = i + 2;
      for (; j < text.length && depth > 0; j++) {
        const d = text[j];
        if (q === "'") { if (d === "'") q = ""; continue; }
        if (d === "\\") { j++; continue; }
        if (q === '"') { if (d === '"') q = ""; continue; }
        if (d === "'" || d === '"') q = d;
        else if (d === "(") depth++;
        else if (d === ")") depth--;
      }
      if (depth > 0) return null;
      out.push(text.slice(i + 2, j - 1));
      i = j - 1;
      continue;
    }
    if (c === '"') quote = quote === '"' ? "" : '"';
    else if (c === "'" && quote === "") quote = "'";
  }
  return out;
}

type Stmt = { start: number; end: number; text: string; bare: string; subst: boolean; pipeBefore: boolean; pipeAfter: boolean };
type StmtWords = { words: ShellWord[]; head: ShellWord | undefined; at: number };

/**
 * The line with every statement `cuttable` accepts replaced by a space, or the
 * line as it is when its statements cannot be listed (a heredoc, an open quote,
 * a group closed into a pipe or a redirect, an `exec` that rewires output).
 * `ctx.read` gives a statement's command words and the index of its head.
 */
function cutStatements(raw: string, cuttable: (s: Stmt, ctx: { read: (s: Stmt) => StmtWords; all: Stmt[] }) => boolean | string, groupWrites = false): string {
  if (hasHeredocOperator(raw)) return raw;
  const stmts: Stmt[] = [];
  let cur: Stmt = { start: 0, end: 0, text: "", bare: "", subst: false, pipeBefore: false, pipeAfter: false };
  let ansi = false;
  let dollar = -1;
  let quote = "";
  let paren = 0;
  const opened: Array<[number, string]> = [];
  const cut = (at: number, len: number, pipe: boolean) => {
    cur.end = at;
    cur.pipeAfter = pipe;
    stmts.push(cur);
    cur = { start: at + len, end: 0, text: "", bare: "", subst: false, pipeBefore: pipe, pipeAfter: false };
  };
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (c === "$") dollar = i;
    // Inside single quotes a backslash is a plain character: `'x\'` ends the quote; inside `$'…'` (ANSI-C) it escapes the next character.
    if (quote === "'") { if (ansi && c === "\\") { i++; continue; } if (c === "'") { quote = ""; ansi = false; } continue; }
    if (c === "\\") { cur.bare += " "; i++; continue; }
    if (c === "`") { cur.subst = true; continue; }
    // A `$(` opens a command line of its own, quoted afresh even inside double quotes: the quote it opened in comes back at its `)`.
    if (c === "$" && raw[i + 1] === "(") { cur.subst = true; opened.push([paren, quote]); quote = ""; paren++; i++; continue; }
    if (quote === '"') { if (c === '"') quote = ""; continue; }
    // `<( )` and `>( )` hand a body to another process: its `;` and newlines split nothing here.
    if ((c === "<" || c === ">") && raw[i + 1] === "(") { cur.subst = true; opened.push([paren, quote]); paren++; i++; continue; }
    if (c === "'" || c === '"') { ansi = c === "'" && dollar === i - 1; quote = c; continue; }
    if (paren > 0) {
      if (c === "(") paren++;
      else if (c === ")") {
        paren--;
        const top = opened[opened.length - 1];
        if (top && top[0] === paren) { quote = top[1]; opened.pop(); }
      }
      continue;
    }
    if (c === "\n" || c === ";") { cut(i, 1, false); continue; }
    if (c === "&" && (raw[i + 1] === ">" || /[<>]/.test(raw[i - 1] ?? ""))) { cur.bare += c; continue; }
    if (c === "&" || c === "|") {
      const two = raw[i + 1] === c;
      const pipe = c === "|" && !two;
      const amp = pipe && raw[i + 1] === "&";
      cut(i, two || amp ? 2 : 1, pipe);
      if (two || amp) i++;
      continue;
    }
    cur.bare += c;
  }
  if (quote || paren > 0) return raw;
  cur.end = raw.length;
  stmts.push(cur);
  for (const s of stmts) s.text = raw.slice(s.start, s.end);
  // A closer ends a group, subshell or loop: a `)` or `}` anywhere in a statement's bare text (`(printf x; cat) | sh`), or a `done`, `fi`, `esac` word.
  const closer = (s: Stmt) => /[})]|(?:^|\s)(?:done|fi|esac)\b/.test(s.bare);
  // #4821: a group's own `} > file` is no pipe into anything: its prints are file writes, read by withoutDataFileWrites.
  // A walk over one redirect at a time (a nested repeat in one pattern backtracks super-linearly).
  const groupToFile = (s: Stmt) => {
    if (!groupWrites || s.pipeAfter) return false;
    const head = /^\s*\}/.exec(s.bare);
    if (!head) return false;
    let rest = s.bare.slice(head[0].length);
    let seen = 0;
    for (;;) {
      rest = rest.replace(/^\s+/, "");
      if (rest === "") return seen > 0;
      const m = /^(?:\d+|&)?>>?\s*[^\s<>|&;(){}]+/.exec(rest);
      if (!m) return false;
      rest = rest.slice(m[0].length);
      seen++;
    }
  };
  if (stmts.some(s => closer(s) && !groupToFile(s) && (s.pipeAfter || /[<>]/.test(s.bare)))) return raw;
  // An `exec` with a redirect rewires every later statement (`exec > >(bash); printf …`): keep them all.
  // Read in the statement's own words (#4810): an `exec` inside a quoted string, with a `>` far past its closing quote, is no rewiring.
  // `exec>x` has its redirect glued to it, and `ex\ec` spells it with an escape: both are read.
  if (stmts.some(s => (/(?:^|[\s({`])exec(?=[\s<>&|;)]|$)/.test(s.bare) || /^[\s({`]*exec(?=[\s<>&|;)]|$)/.test(raw.slice(s.start, s.end).replace(/[\\"']/g, ""))) &&(s.subst || /[<>]/.test(s.bare)))) return raw;
  // Each statement is tokenised once: a cut that looks at every other statement per print would be quadratic.
  const memo = new Map<Stmt, StmtWords>();
  const read = (s: Stmt): StmtWords => {
    const seen = memo.get(s);
    if (seen) return seen;
    const words = commandProper((tokenizeShell(raw.slice(s.start, s.end), true) ?? []).flat());
    let at = 0;
    // A group's opening `{` is a word with a brace in it, so it reads as an expansion: it is still the group's brace, not a head.
    while (at < words.length && ((words[at].text === "{" && !words[at].quoted) || (!words[at].meta && (SHELL_KEYWORDS.has(words[at].text) || ASSIGNMENT.test(words[at].text))))) at++;
    const result = { words, head: words[at], at };
    memo.set(s, result);
    return result;
  };
  const ctx = { read, all: stmts };
  let out = "";
  let from = 0;
  for (const s of stmts) {
    const verdict = cuttable(s, ctx);
    if (!verdict) continue;
    out += raw.slice(from, s.start) + " " + (typeof verdict === "string" ? verdict + " " : "");
    from = s.end;
  }
  return out + raw.slice(from);
}

/**
 * Whether a statement's output goes nowhere a shell reads: no substitution, no input, no pipe into anything but a
 * counter. `writes` says it also holds a `>` to a file other than /dev/null (the caller decides whether that file may be run).
 * A pipe hands its matches to a shell (`grep '^gh issue close' todo | sh`), a `>` writes them where one may run them.
 * `2>/dev/null`, `2>&1` and `&>/dev/null` send the output nowhere a shell reads; a pipe into `head`, `wc` and the like only counts it.
 */
function outputStaysInert(s: Stmt, ctx: { read: (s: Stmt) => StmtWords; all: Stmt[] }, pipeIn = false): { writes: boolean } | null {
  const bare = s.bare.replace(/(?:\d*|&)>\s*\/dev\/null(?![\w.\/,-])|\d*>&\d+/g, " ");
  // #5143: `pipeIn` lets a search read the pipe before it (`grep -n x f | grep -E "a|b"`): it only filters what it is handed, and what it prints is judged below.
  if (s.subst || (s.pipeBefore && !pipeIn) || /</.test(bare)) return null;
  // A `>` to a file is read like a print's: the file may only be read, never run (`grep x t > rows; bash mk.sh rows out`).
  const writes = />/.test(bare);
  if (writes && s.pipeAfter) return null;
  for (let n = ctx.all.indexOf(s); ctx.all[n].pipeAfter; n++) {
    const next = ctx.all[n + 1];
    const { words: nextWords, head: nextHead } = ctx.read(next);
    // `sort -o FILE` and `uniq IN OUT` write a file: any option letter o or an operand pair is refused by reading only plain counters.
    if (next.subst || /[<>(){}]/.test(next.bare) || !nextHead || nextHead.meta || nextHead.quoted || !/^(?:head|tail|wc|sort|uniq|grep|egrep|fgrep|cut|tr|column)$/.test(nextHead.text)) return null;
    // #4988: a filter only reads its input and prints; none of them has an option that writes a file or runs a program
    // (a substitution, redirect or process substitution in its words was refused above).
    if (/^(?:grep|egrep|fgrep|cut|tr|column)$/.test(nextHead.text)) continue;
    // GNU getopt takes any prefix of `--output` (`--o=run.sh`); `uniq IN OUT` writes OUT.
    // `sort --compress-program=sh` (any prefix of it, `--c…`) pipes its temporary files through a program.
    if (nextWords.some(w => w.meta || /^-[a-zA-Z]*o|^--[oc]/.test(w.text))) return null;
    if (nextHead.text === "uniq" && nextWords.filter(w => !/^-./.test(w.text) || w.text === "-").length > 2) return null;
  }
  return { writes };
}

/** Text whose only expansions are bare `$NAME` or `${NAME}`: any other (`$(…)`, `${V:-x}`, a backtick) builds text. */
const onlyVariables = (text: string) => !/[$`]/.test(text.replace(/\$(?:\w+|\{\w+\})/g, ""));
const CONTAINER_PATH = /^(?:\/usr\/(?:local\/)?bin|\/bin|\/opt\/homebrew\/bin)\/(?:docker|podman)$/;
/**
 * #4988: the index of the `docker` or `podman` head, or -1. It may sit behind `sudo` (flags `-n -E -H -k -b -S`) or `env`
 * (`-i` and `NAME=value` words), and be spelled by one of the system paths the program installs to. Any other option
 * (`sudo -u X`, `env -S …`) takes a value or runs one, so it is not read.
 */
function containerHeadAt(words: ShellWord[], at: number): number {
  const plain = (w?: ShellWord): w is ShellWord => !!w && !w.meta && !w.quoted;
  let i = at;
  const wrapper = words[i];
  if (plain(wrapper) && /^(?:sudo|env)$/.test(wrapper.text)) {
    const isSudo = wrapper.text === "sudo";
    for (i++; plain(words[i]) && (isSudo ? /^-[nEHkbS]+$/.test(words[i].text) : words[i].text === "-i" || ASSIGNMENT.test(words[i].text)); i++);
  }
  const head = words[i];
  return plain(head) && (/^(?:docker|podman)$/.test(head.text) || CONTAINER_PATH.test(head.text)) ? i : -1;
}

/**
 * #4983: a docker or podman `--format <t>` operand is a Go template the program prints, never a command. `podman ps
 * --format '{{.Names}} {{.Status}}'` runs nothing, yet as a runner's multi-word argument it read as a command line of two
 * expansion heads. Only the template operand is replaced (by one word with no space); every other argument reads as before.
 * Kept whole: a statement with a `run`, `exec` or `create` word (those hand later words to a container), any expansion
 * in its other words, an output that reaches a shell or a file, or a `--format` the words do not account for.
 */
function withoutFormatTemplates(raw: string): string {
  if (!/--format/.test(raw) || !/\b(?:docker|podman)\b/.test(raw)) return raw;
  // A function or alias named like the program (`docker() { sh -c "$3"; }; docker ps --format '…'`) runs its arguments: nothing is a listing.
  if (/\b(?:docker|podman)\s*\(|\bfunction\s+(?:docker|podman)\b|\balias\b/.test(raw)) return raw;
  const TEMPLATE = /(?<=^|\s)--format(?:=|\s+)(?:'[^']*'|"[^"\\`$]*")/g;
  return cutStatements(raw, (s, ctx) => {
    const found = s.text.match(TEMPLATE);
    if (!found) return false;
    const out = outputStaysInert(s, ctx);
    if (!out || out.writes) return false;
    const replaced = s.text.replace(TEMPLATE, "--format=T");
    const words = commandProper((tokenizeShell(replaced, true) ?? []).flat());
    const at = words.findIndex(w => !(!w.meta && (SHELL_KEYWORDS.has(w.text) || ASSIGNMENT.test(w.text))));
    const headAt = containerHeadAt(words, at);
    if (headAt < 0) return false;
    if (words.some(w => /^(?:run|exec|create|unshare|ssh|runlabel|play|kube|service)$/.test(w.text))) return false;
    // #4988: an operand may name a variable (`--filter name=$N`) only where the subcommand is literal and a listing's: a `$V` could be `run`.
    const expands = words.filter(w => w.meta);
    if (expands.length) {
      if (!expands.every(w => onlyVariables(w.text))) return false;
      // The subcommand is the word right after the head: a global option with a value (`docker -c ps $V …`) would shift it.
      const sub = words[headAt + 1];
      if (!sub || sub.meta || sub.quoted || !/^(?:ps|images|inspect|info|version|stats|top|logs|ls|port|history|diff|search|events)$/.test(sub.text)) return false;
    }
    // Each `--format` the replacement took must be a word of its own, not text inside another quoted word.
    if (words.filter(w => w.text === "--format=T").length !== found.length) return false;
    return replaced;
  });
}

/**
 * #4810: a `grep` reads; its quoted words are a pattern it matches, never a
 * command it runs. `grep -c 'gh issue close' f` closes nothing. The statement
 * is cut out of the line like an inert print is, and only when nothing hands it
 * text or takes its output into a command: no `<` or `<<<`, no substitution.
 * `rg --pre CMD` runs CMD, so `rg` with `--pre` stays.
 */
function withoutSearches(raw: string): string {
  if (!/\b(?:e|f)?grep\b|\brg\b/.test(raw)) return raw;
  // A function or alias named like a search (`grep() { sh -c "$1"; }; grep 'gh issue close 5'`) runs its argument: nothing is a search.
  if (/\b(?:e|f)?grep\s*\(|\brg\s*\(|\bfunction\s+(?:(?:e|f)?grep|rg)\b|\balias\b/.test(raw)) return raw;
  return cutStatements(raw, (s, ctx) => {
    // Only a pipe from another search is read as one (`grep -n x f | grep -E "a|b"`): any other source (`git show … | grep`, `podman ps | grep`) keeps its own reading.
    const prev = ctx.all[ctx.all.indexOf(s) - 1];
    const fromSearch = !!prev && prev.pipeAfter && s.pipeBefore && (() => { const h = ctx.read(prev).head; return !!h && !h.meta && !h.quoted && /^(?:grep|egrep|fgrep|rg)$/.test(h.text); })();
    const out = outputStaysInert(s, ctx, fromSearch);
    if (!out) return false;
    const { writes } = out;
    const { words, head, at } = ctx.read(s);
    if (!head || head.meta || head.quoted || !/^(?:grep|egrep|fgrep|rg)$/.test(head.text)) return false;
    // rg runs the command of `--pre` and of `--hostname-bin` (also with a value joined by `=` or an expansion).
    if (words.some(w => /^--(?:pre|hostname-bin)(?:=|$)/.test(w.text) || w.meta && /^--(?:pre|hostname-bin)/.test(w.text))) return false;
    if (!writes) return true;
    const targets = writtenFiles(words, at + 1);
    return targets !== null && targets.length > 0 && fileGoesUnused(s, ctx, targets);
  });
}

/** The words of `ws` after a shell word: the first one that is not an option (or an option's value) is the script it reads. */
function scriptOperand(ws: ShellWord[]): ShellWord | undefined {
  for (let k = 0; k < ws.length; k++) {
    const t = ws[k].text;
    // `-o NAME` takes a value, and so does the last letter of a cluster: `-euo pipefail`, `+eo pipefail`.
    if (/^[-+][a-zA-Z]*[oO]$/.test(t) || t === "--rcfile" || t === "--init-file") { k++; continue; }
    if (t === "--") return ws[k + 1];
    if (/^[-+]./.test(t) && !ws[k].meta) continue;
    return ws[k];
  }
  return undefined;
}

/** A path as a file system reads it: `/tmp//x`, `/tmp/../tmp/x` and `.//x` are the names `/tmp/x`, `/tmp/x` and `x`. */
const normPath = (p: string) => (p === "" ? p : posix.normalize(p));

/**
 * #4810: a print whose output goes to a file (`printf … > t.title`) hands no
 * text to a shell unless a shell is told to read that file: as its script
 * operand (`sh t`, `source t`, `. t`), on its stdin (`sh < t`), or as a word of
 * a statement that is no shell (`cat t | sh`, `chmod +x t`, which stays read as
 * before). `bash prep.sh o/r c.md t.title` runs `prep.sh` and only names t.title.
 */
function withoutDataFileWrites(raw: string): string {
  if (!/>/.test(raw)) return raw;
  return cutStatements(raw, (s, ctx) => {
    // Each print is compared with every other statement: a very long line keeps its prints, as it did on main (the hook runs on every command).
    if (ctx.all.length > 100) return false;
    if (s.pipeBefore || s.pipeAfter || /</.test(s.bare)) return false;
    const { words, head, at } = ctx.read(s);
    if (!head || head.meta || head.quoted || !/^(?:echo|printf|print)$/.test(head.text)) return false;
    if (words.slice(at + 1).some(w => /^-[a-zA-Z]*v/.test(w.text) && w.text !== "-")) return false;
    if (head.text !== "echo" && words[at + 1]?.meta) return false;
    let targets = writtenFiles(words, at + 1, true);
    // #4821: a print with no redirect of its own inside `{ …; } > file` writes that file.
    if (targets !== null && targets.length === 0) targets = groupTargets(s, ctx);
    if (targets === null || targets.length === 0 || !fileGoesUnused(s, ctx, targets)) return false;
    if (!s.subst) return true;
    // #5384: a substitution in the data of a print that only writes a file runs its body (`echo "$(date) x" >> n.md`): the print is cut and the
    // bodies stay on the line, to be read like any other command, as `withoutInertPrints` does for a print with no redirect.
    const bodies = substitutionBodies(s.text);
    if (bodies === null || bodies.some(b => /#|\$\{|<<|(?:^|[^\w-])case(?![\w-])/.test(b) || TEXT_RUNNER.test(b.replace(/["'\\]/g, "")))) return false;
    return bodies.join("; ");
  }, true);
}

/** The files the `} > f` that closes the group holding `s` writes: null when `s` is in no group, or the group is not closed by one. */
function groupTargets(s: Stmt, ctx: { read: (s: Stmt) => StmtWords; all: Stmt[] }): string[] | null {
  let depth = 0;
  for (let n = ctx.all.indexOf(s) + 1; n < ctx.all.length; n++) {
    const o = ctx.all[n];
    const opens = (o.bare.match(/\{/g) ?? []).length;
    const closes = (o.bare.match(/\}/g) ?? []).length;
    if (opens === 0 && closes === 1 && depth === 0) return writtenFiles(ctx.read(o).words, 0, true);
    depth += opens - closes;
    if (depth < 0) return null;
  }
  return null;
}

/** A statement that is only loop or group syntax: `for i in 1 2`, `done`, `fi`, `} > file`. */
function loopSyntax(o: Stmt): boolean {
  if (o.subst) return false;
  if (/^\s*(?:(?:do|then|else)\s+)*(?:done|fi|\}|do|then|else)(?!\w)/.test(o.bare) && !/[<>|&]/.test(o.bare.replace(/(?:\d+|&)?>>?\s*[^\s<>|&;(){}]+/g, ""))) return true;
  return /^\s*for\s+\w+\s+in\b/.test(o.bare);
}

/** Whether every statement but `s` is a plain reader, a print or loop syntax: nothing on the line runs a file or reads a name it builds. */
function otherwisePlain(s: Stmt, ctx: { read: (s: Stmt) => StmtWords; all: Stmt[] }): boolean {
  return ctx.all.every(o => {
    if (o === s) return true;
    if (o.subst || o.pipeBefore) return false;
    if (loopSyntax(o)) return true;
    const h = ctx.read(o).head;
    return !!h && !h.meta && !h.quoted && /^(?:echo|printf|print|true|false|test|\[|cat|head|tail|wc|ls|sort|uniq|date|pwd|basename|dirname|grep|egrep|fgrep|rg|stat|file|diff|cmp|tr|cut|cd)$/.test(h.text);
  });
}

/**
 * The files the words from `from` on write (`> f`, `>> f`, `2>f`, `&>f`): null when one is not a plain name.
 * A write to /dev/null or to another descriptor (`2>&1`) writes no file.
 */
function writtenFiles(words: ShellWord[], from: number, allowVariable = false): string[] | null {
  const targets: string[] = [];
  for (let k = from; k < words.length; k++) {
    const m = /^(?:\d+|&)?>>?(.*)$/.exec(words[k].text);
    if (!m) continue;
    // `>"t.title"` tokenises as one quoted word: whether the operator or the name was quoted is not known, so the statement stays.
    if (words[k].quoted) return null;
    const target = m[1] === "" ? words[++k] : { text: m[1], meta: /[$`*?[{~]/.test(m[1]) };
    // #4814: a `~/…` target is a literal home path (live sessions write their title and body files there); `~user` and a `..` climb stay.
    // #4821: with `allowVariable`, a name with a plain `$var` in it (`post-$i.md`) is a target too: fileGoesUnused then wants a line of readers only.
    if (!target || (target.meta && !homePath(target.text) && !(allowVariable && /^[\w.\/-]*(?:\$\w+|\$\{\w+\})[\w.\/$-]*$/.test(target.text)))) return null;
    if (target.text === "/dev/null" || /^&\d+$/.test(target.text)) continue;
    if (target.text.startsWith("&")) return null;
    targets.push(normPath(target.text));
  }
  // A name with a blank is split by `names_in`: it can never match a use, so the statement stays.
  return targets.some(t => /[\s=;|&<>()"'`]/.test(t)) ? null : targets;
}

/** A `~/…` path with no expansion and no `..`: a literal file under the home folder. */
function homePath(t: string): boolean {
  return t.startsWith("~/") && !/[$`*?[{]/.test(t) && !t.split("/").includes("..");
}

/** The words of `ws` with every redirection (`> f`, `2>&1`) taken out: a write names a file, it does not use it. */
function withoutRedirects(ws: ShellWord[]): ShellWord[] {
  const out: ShellWord[] = [];
  for (let k = 0; k < ws.length; k++) {
    if (!ws[k].quoted && /^(?:\d+|&)?>>?$/.test(ws[k].text)) { k++; continue; }
    if (!ws[k].quoted && /^(?:\d+|&)?>>?./.test(ws[k].text)) continue;
    out.push(ws[k]);
  }
  return out;
}

/**
 * Whether no other statement of the line reads the files `s` writes (`targets`) as a shell would run them, so that what `s`
 * wrote is data. A shell statement is read by its script operand, its options and its stdin; any other statement that names
 * the file stays a use, unless it is a plain reader whose output goes nowhere (`tail -1 out`).
 */
function fileGoesUnused(s: Stmt, ctx: { read: (s: Stmt) => StmtWords; all: Stmt[] }, targets: string[]): boolean {
  // Each statement is compared with every other: a very long line keeps its prints, as it did on main (the hook runs on every command).
  if (ctx.all.length > 100) return false;
  // #4821: a name built from a variable cannot be matched against a use: it is data only on a line that runs nothing but readers.
  if (targets.some(t => t.includes("$"))) return otherwisePlain(s, ctx);
  // A relative name means something else after a `cd`; an absolute one does not.
  const absolute = targets.every(t => t.startsWith("/") || t.startsWith("~/"));
  // Compared by last segment: a relative target is also reached as an absolute path, or after a `cd` inside a `-c` string.
  const names = new Set(targets.map(t => posix.basename(t)));
  // Any word that holds a target name, as a word or as a token of a quoted string (`bash -c 'bash run.sh'`), and any word
  // that an expansion, a tilde or a glob could turn into one (`bash $D/x`, `sh "$D/x"`, `sh /tmp/$0`).
  const names_in = (ws: ShellWord[]) => ws.some(w => w.text.split(/[\s"'`;|&<>()=]+/).some(t => t !== "" && (names.has(posix.basename(normPath(t))) || /\$[A-Za-z_{(@*0-9]|~(?!\/)|~\/\S*\.\.|\{|[*?[]/.test(t)))
    || /`/.test(w.text) || (w.meta && !w.quoted && /[*?[]/.test(w.text)));
  for (const other of ctx.all) {
    if (other === s) continue;
    const { words: ws, head: oh, at: oat } = ctx.read(other);
    // #5114: the list of a `for v in a b *.sh` loop only gives `v` its words: it is no use of a file when no word can be one of the targets.
    if (forLoopWords(other, ctx)?.every(w => !globCouldBe(w, names))) continue;
    // A `cd` moves what a relative name means: the statement stays. An absolute name is the same after it, and a `cd` runs nothing.
    // #4821: a `cd` before the write moves the write and every use after it alike.
    if (oh && /^(?:cd|pushd|popd)$/.test(oh.text)) { if (absolute || ctx.all.indexOf(other) < ctx.all.indexOf(s)) continue; return false; }
    const shellHead = oh && !oh.meta && (SHELLS.has(baseOf(oh)) || /^(?:eval|source|\.)$/.test(oh.text));
    if (shellHead) {
      if (/</.test(other.bare)) return false;
      const rest = ws.slice(oat + 1);
      // `-c` text is a script of its own: any name it holds is a use.
      if (rest.some(w => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(w.text))) { if (names_in(ws)) return false; continue; }
      // A process substitution reads the file through another command (`bash <(cat t)`): the print stays.
      if (rest.some(w => /^[<>]\(/.test(w.text))) return false;
      const script = scriptOperand(rest);
      if (names_in(ws.slice(0, oat).filter(w => w.quoted || !/^[{(]$/.test(w.text)))) return false;
      // A tilde script is a literal path unless it climbs out of the home folder (`~/../../tmp/x`).
      // #5114: a script path that holds only plain `$var` expansions is no reach to the file when none of them can name it (scriptCannotNameFile).
      if (script && (/[`*?[{]/.test(script.text.replace(/\$\{\w+\}/g, "")) || (/\$/.test(script.text) && !scriptCannotNameFile(script.text, ctx, names)) || (script.text.startsWith("~") && script.text.includes("..")))) return false;
      // The options before the script (`--rcfile T`) and the script itself; a shell with no script reads stdin, and its options are all there is.
      if (names_in(rest.slice(0, script ? rest.indexOf(script) : rest.length)) || (script && names.has(posix.basename(normPath(script.text.replace(/[)};&|]+$/, "")))))) return false;
      continue;
    }
    // A statement that only writes the file (`perl … > out 2>&1`) does not use it.
    const used = withoutRedirects(ws);
    if (!names_in(used)) continue;
    // A plain reader with no pipe, substitution or file of its own hands its text to the terminal, not to a shell.
    const reads = oh && !oh.meta && !oh.quoted && /^(?:cat|head|tail|wc|grep|egrep|fgrep|ls|stat|file|diff|cmp|echo|printf|print)$/.test(oh.text);
    // #5285: a literal home path (`~/a/b.out`, no expansion, no `..`) is a plain name, as it is as a write target (`homePath`): `tail -3 ~/a/b.out` reads the file the print appended to.
    const reachesBeyondName = (w: ShellWord) => w.meta && /^[~\/]/.test(w.text) && !homePath(w.text);
    // #5405: a reader piped only into pure filters (`tail -4 out | cut -c1-200`) still hands its text to the terminal.
    if (reads && (!other.pipeAfter || outputStaysInert(other, ctx, true) !== null) && !other.subst && !/[<>]/.test(other.bare.replace(/(?:\d*|&)>\s*\/dev\/null(?![\w.\/,-])|\d*>&\d+/g, " ")) && !used.some(reachesBeyondName)) continue;
    // #5114: another print that only appends to plain files (`echo "MISS $r" >> log`) holds the name as text it prints, which runs nothing.
    if (oh && !oh.meta && !oh.quoted && /^(?:echo|printf|print)$/.test(oh.text) && !other.pipeBefore && !other.pipeAfter && !other.subst && !/</.test(other.bare) && (writtenFiles(ws, oat + 1, true)?.length ?? 0) > 0 && !used.some(reachesBeyondName)) continue;
    return false;
  }
  // A file no statement names may still be read by a tool that finds it itself (`make` reads Makefile, a shell its rc file,
  // `rake`, `ls | env xargs sh`): it is data only when every other statement is a plain reader, a print or a no-op.
  // #4859: a statement that names the file is no proof the file is unused by a finder: `printf x > Makefile; cat Makefile; make`.
  // The early return holds only for a file no tool finds by itself: an absolute path whose name is no convention name or dotfile,
  // and whose folder no other statement names (`make -C dir`). Any other file falls through to the plain-readers line below.
  const dirs = new Set(targets.flatMap(t => { const d = posix.dirname(t); return [d, d.replace(/^~(?=\/|$)|\$\{?HOME\}?/g, process.env.HOME ?? "~")]; }));
  const folderNamed = ctx.all.some(o => o !== s && ctx.read(o).words.some(w => { const x = w.text.replace(/^~(?=\/|$)|\$\{?HOME\}?/g, process.env.HOME ?? "~"); return /[$`]/.test(x) || dirs.has(normPath(x).replace(/\/+$/, "") || "/"); }));
  const foundByItself = targets.some(t => FOUND_BY_ITSELF.test(posix.basename(t)));
  // #4871: a print whose literal text holds the letters of `gh issue close` may build one, so a file it wrote and a script was handed
  // (`bash run.sh /tmp/d/x`), or a finder reads under a name no list holds (`Taskfile.yml`), is no data. A title print cannot spell one.
  // #4987: a relative name is the same as an absolute one while no `cd`, `pushd` or `popd` of the line can move it (the loop above returned for a `cd` after the write).
  const movesFolder = ctx.all.some(o => o !== s && /^(?:cd|pushd|popd)$/.test(ctx.read(o).head?.text ?? ""));
  if ((absolute || !movesFolder) && !foundByItself && !folderNamed && !printsCouldSpellClose(s, ctx) && ctx.all.some(o => o !== s && names_in(ctx.read(o).words))) return true;
  // #4921: a print that cannot spell a close, beside a shell run on a literal script (`bash run.sh & echo started >> log`): no loop above found the
  // script naming the file, and a shell given a script reads that script, not the print, so the line holds no text a shell reads from it. A file a tool finds by itself (`~/.zshenv`, `Makefile`) keeps the print.
  const spells = foundByItself || printCouldSpellClose(s, ctx);
  return ctx.all.every(o => {
    if (o === s) return true;
    const { head: h } = ctx.read(o);
    if (loopSyntax(o)) return true;
    // #5313: `R=/x/run.sh` on a line of its own gives a name one literal path: it runs nothing and reads no file.
    const ows = ctx.read(o).words;
    if (!o.subst && ows.length > 0 && ows.every(w => { const [n, v] = [w.text.split("=")[0], w.text.slice(w.text.indexOf("=") + 1)]; return !w.meta && /^[A-Za-z_]\w*=(?:\/|~\/)[\w.@%+:,=\/-]*\.sh$/.test(w.text) && !EFFECTIVE_VARS.test(n) && !SCRIPT_VAR_DENY.test(n) && !names.has(posix.basename(v)); })) return true;
    if (!spells && runsLiteralScript(o, ctx, names, [...dirs])) return true;
    return !o.subst && !!h && !h.meta && !h.quoted && /^(?:echo|printf|print|true|false|test|\[|cat|head|tail|wc|ls|sort|uniq|date|pwd|basename|dirname|grep|egrep|fgrep|rg|stat|file|diff|cmp|tr|cut|cd)$/.test(h.text);
  });
}

/**
 * #5114: the words of a `for v in w1 w2 …; do` statement, or null when `s` is no such loop or a word is more than a literal name or a glob
 * (an expansion, a substitution, a tilde, a brace or bracket pattern).
 */
function forLoopWords(s: Stmt, ctx: { read: (s: Stmt) => StmtWords }): string[] | null {
  if (s.subst || s.pipeBefore || s.pipeAfter || !/^\s*for\s+\w+\s+in\b/.test(s.bare)) return null;
  const ws = ctx.read(s).words;
  const k = ws.findIndex(w => w.text === "in" && !w.quoted);
  if (k < 0) return null;
  const list = ws.slice(k + 1);
  return list.length > 0 && list.every(w => /^[\w.\/*?+,@%:-]+$/.test(w.text)) ? list.map(w => w.text) : null;
}

/** Whether the glob (or plain name) `w` could name a file whose base name is one of `names`: compared by last segment, as the targets are. */
function globCouldBe(w: string, names: Set<string>): boolean {
  const last = posix.basename(w.replace(/\/+$/, "") || "/");
  const re = new RegExp("^" + last.replace(/[.+,@%:\\^$|()[\]{}-]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".") + "$");
  return [...names].some(n => re.test(n));
}

/**
 * #5114: whether a script path made of literals and plain `$var` / `${var}` expansions cannot be a file the line printed to.
 * A variable the line never sets takes its value from outside the line, which cannot name a file this line is only now writing;
 * one a `for v in …` loop gives its words is read by those words, each tested as a glob against the names written.
 * Any other way the line could set a variable (an assignment, `read`, `export`, `printf -v` …) leaves the path a reach.
 */
function scriptCannotNameFile(script: string, ctx: { read: (s: Stmt) => StmtWords; all: Stmt[] }, names: Set<string>): boolean {
  const rest = script.replace(/\$(?:[A-Za-z_]\w*|\{[A-Za-z_]\w*\})/g, "");
  if (/[$`*?[{~\\]/.test(rest)) return false;
  const vars = [...script.matchAll(/\$(?:([A-Za-z_]\w*)|\{([A-Za-z_]\w*)\})/g)].map(m => m[1] ?? m[2]);
  // `$_` is the last argument of the previous command on the line: it can name the printed file.
  if (vars.includes("_")) return false;
  const loops: string[][] = [];
  for (const v of vars) {
    const defs = ctx.all.filter(o => new RegExp(`(?:^|[\\s;&|({])${v}\\+?=|\\bfor\\s+${v}\\s+in\\b|\\b(?:read|mapfile|readarray|declare|typeset|local|export|getopts|printf\\s+-v)\\b[^;&|]*\\b${v}\\b|\\beval\\b|\\bnamerefs?\\b`).test(o.bare));
    if (defs.length === 0) continue;
    const words = defs.length === 1 ? forLoopWords(defs[0], ctx) : null;
    if (!words || !new RegExp(`^\\s*for\\s+${v}\\s+in\\b`).test(defs[0].bare)) return false;
    loops.push(words);
  }
  // Every variable is unset: the value comes from outside the line.
  if (loops.length === 0) return true;
  // One variable, a loop's: each of its words put in the path's place is tested. A mix of variables is not read.
  return loops.length === 1 && vars.length === 1 && !globsReach(script, loops[0], vars[0], names);
}

/** Whether a loop word put in the script path's place gives a name whose last segment can be a name written. */
function globsReach(script: string, words: string[], v: string, names: Set<string>): boolean {
  return words.some(w => globCouldBe(script.replace(new RegExp(`\\$(?:${v}\\b|\\{${v}\\})`, "g"), w), names));
}

/**
 * #5114: whether an operand could make a script read a folder that holds a printed file: a `..` climb, the folder itself, a folder above it,
 * or a relative spelling of it (`fb` for `/tmp/fb`). A script run on such an operand may run what it finds there.
 */
function reachesFolder(operand: string, dirs: string[]): boolean {
  // #5285: `~/a` and the home folder's own spelling of it are one folder.
  const home = (t: string) => t.replace(/^~(?=\/|$)/, process.env.HOME ?? "~");
  dirs = dirs.map(home);
  operand = home(operand);
  if (operand.split("/").includes("..")) return true;
  const o = normPath(operand).replace(/\/+$/, "");
  if (o === "" || o === ".") return true;
  return dirs.some(d => d === o || d.startsWith(o + "/") || d.endsWith("/" + o) || d.split("/").includes(o));
}

/** A shell run on one literal script, with no `-c` text, stdin, substitution or process substitution: what it runs is that script. */
function runsLiteralScript(o: Stmt, ctx: { read: (s: Stmt) => StmtWords; all?: Stmt[] }, names?: Set<string>, dirsOf?: string[]): boolean {
  if (o.subst || /</.test(o.bare)) return false;
  const { words, at: first } = ctx.read(o);
  // `nohup` and `setsid` take no option of their own that changes what the next word runs.
  let at = first;
  while (/^(?:nohup|setsid)$/.test(words[at]?.text ?? "") && !words[at].meta && !words[at].quoted) at++;
  const head = words[at];
  if (!head || head.meta || head.quoted || !SHELLS.has(baseOf(head))) return false;
  const rest = withoutRedirects(words.slice(at + 1));
  if (rest.some(w => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(w.text) || /^[<>]\(/.test(w.text))) return false;
  const script = scriptOperand(rest);
  // An operand after the script (`bash run.sh a b`) is a file the script may read: it is no literal run of one script alone.
  // #5114: with `names`, an operand that is a plain literal naming none of the printed files (nor their folder) is no reach to them (`bash mb.sh --only 'rows'`).
  const operands = script ? rest.slice(rest.indexOf(script) + 1) : [];
  // #5285: a literal home path (`~/a/b.sh`, `homePath`) is as plain a name as `a/b.sh`: the tilde only says which folder.
  const plainOperand = (w: ShellWord) => (homePath(w.text) || (!w.meta && !/[$`*?[{~\\]/.test(w.text))) && ![...names ?? []].some(n => w.text.split(/[\s"'`;|&<>()=]+/).some(t => t !== "" && posix.basename(normPath(t)) === n)) && !reachesFolder(w.text, dirsOf ?? []);
  if (!script || (operands.length > 0 && !(names && operands.every(plainOperand)))) return false;
  // #5114: with `names` and the line's statements, a path of plain `$var` expansions that cannot name those files is run like a literal one.
  if (names && ctx.all && /\$/.test(script.text) && !/[`*?[{~]/.test(script.text.replace(/\$\{\w+\}/g, ""))) return scriptCannotNameFile(script.text, { read: ctx.read, all: ctx.all }, names);
  return homePath(script.text) || (!script.meta && !/[$`*?[{~]/.test(script.text));
}

/**
 * #4871: whether `s` is a print (`echo`, `printf`, `print`) or a search (`grep`, `rg`) whose literal pieces can be put in some order that
 * holds `gh issue close` in sequence: `printf 'gh issue c%se 5' los` and `printf '%s %s' gh issue close` do, `printf '%s\n' 'title text'` does not.
 * #5017: the pieces are a format's literal runs between its directives and each argument. Their letters as a bag were the first reading, and
 * any note of twenty words holds the letters of a close (`printf '%s\t%s\n' 'Not filed yet: the card' 'filed as rungate'`), so a data print read as one.
 * Text an expansion supplies is not read (`echo "exit $?"`), as before. A search is read by its pattern and operands (`grep 'gh issue close' t >
 * Taskfile.yml`: its matches come from them); any other statement answers false.
 */
function printCouldSpellClose(s: Stmt, ctx: { read: (s: Stmt) => StmtWords }): boolean {
  return spellsClose(printPieces(s, ctx));
}

/** The literal pieces (lower case) the words `s` prints or searches for are made of, or null when `s` is neither. */
function printPieces(s: Stmt, ctx: { read: (s: Stmt) => StmtWords }): string[] | null {
  const { words, head, at } = ctx.read(s);
  if (!head || head.meta || head.quoted || !/^(?:echo|printf|print|grep|egrep|fgrep|rg)$/.test(head.text)) return null;
  const isPrintf = /^(?:printf|print)$/.test(head.text);
  const rest = withoutRedirects(words.slice(at + 1));
  // The format is the first word that is no option (`-v name` takes the word after it): a directive in it (`%s`, `%-5.2s`, `%%`) is where an argument goes in, so its literal runs are pieces of their own.
  let format = -1;
  for (let k = 0; isPrintf && k < rest.length; k++) {
    if (rest[k].text === "-v") { k++; continue; }
    if (!rest[k].text.startsWith("-")) { format = k; break; }
  }
  return rest.flatMap((w, k) => {
    const text = w.text.replace(/\$(?:\{[^}]*\}|\([^)]*\)|[A-Za-z_]\w*|[?!#@*$-])/g, " ").toLowerCase();
    return k === format ? text.split(/%[-+ #0-9.*]*[a-z%]/) : [text];
  });
}

const CLOSE_LETTERS = "ghissueclose";

/**
 * Whether the pieces, in some order, hold `ghissueclose` as one unbroken run, which is what a splice needs: a piece continues the phrase only by
 * text that is the next stretch of it (blanks and the printf escapes `\t`, `\n` aside), so a note whose words merely hold the letters in order
 * holds nothing. The first piece may carry anything before its end of the phrase's start, and the piece that finishes it anything after. Pieces that
 * continue the phrase from no position are left out; the rest are tried by a walk over subsets, with what each advances from each position
 * tabulated once; more than twelve of them are read as spelling it: a refusal, never a pass.
 */
function spellsClose(pieces: string[] | null): boolean {
  if (pieces === null) return false;
  const n = CLOSE_LETTERS.length;
  const compact = pieces.map(p => p.replace(/\\[abfnrtv]/g, "").replace(/\\(?=[a-z])/g, "").replace(/\s+/g, "")).filter(p => p !== "");
  // The position a piece reaches from position k, or k when it continues the phrase from there by no text of its own.
  const reach = (p: string, k: number): number => {
    if (k === 0) {
      if (p.includes(CLOSE_LETTERS)) return n;
      for (let m = Math.min(n - 1, p.length); m >= 1; m--) if (p.endsWith(CLOSE_LETTERS.slice(0, m))) return m;
      return 0;
    }
    let m = 0;
    while (m < p.length && k + m < n && p[m] === CLOSE_LETTERS[k + m]) m++;
    return m === p.length || k + m === n ? k + m : k;
  };
  const parts = compact.filter(p => Array.from({ length: n }, (_, k) => reach(p, k)).some((r, k) => r > k));
  if (parts.length > 12) return true;
  const advance = parts.map(p => Array.from({ length: n }, (_, k) => reach(p, k)));
  const best = new Array<number>(1 << parts.length).fill(0);
  for (let mask = 1; mask < best.length; mask++) {
    for (let i = 0; i < parts.length; i++) {
      if (mask & (1 << i)) best[mask] = Math.max(best[mask], advance[i][best[mask & ~(1 << i)]]);
    }
    if (best[mask] === n) return true;
  }
  return false;
}

/** #4987: whether the prints that write a file, `s` among them, could spell a close between them (`echo gh issue > a; echo close 1 > b; bash run.sh a b`). */
function printsCouldSpellClose(s: Stmt, ctx: { read: (s: Stmt) => StmtWords; all: Stmt[] }): boolean {
  return spellsClose(ctx.all.filter(o => o === s || /[<>]/.test(o.bare)).flatMap(o => printPieces(o, ctx) ?? []));
}

/** A file name a tool reads without being told (`make` reads Makefile, a shell its rc file, `bun test` a `*.test.ts`). */
const FOUND_BY_ITSELF = /^\.|^(?:Makefile|makefile|GNUmakefile|Rakefile|Justfile|justfile|Dockerfile|Procfile|crontab|package\.json|tsconfig\.json|bunfig\.toml|pyproject\.toml|Cargo\.toml|go\.mod|CLAUDE\.md|AGENTS\.md)$|\.(?:test|spec|mk|mak|rake)\.|\.(?:mk|mak|rake)$/i;

/**
 * An escaped backtick or a backslash pair outside a backtick substitution is a literal (a markdown code span in a heredoc body):
 * it is blanked. Inside an open substitution `\`` opens or closes a nested one, so it is kept for the dot reading.
 */
function blankEscapedOutsideBackticks(raw: string): string {
  let out = "";
  let inTick = false;
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (c === "\\" && (raw[i + 1] === "\\" || raw[i + 1] === "`")) {
      out += inTick ? c + raw[i + 1] : "  ";
      i++;
      continue;
    }
    if (c === "`") inTick = !inTick;
    out += c;
  }
  return out;
}

/** The text with the contents of its single-quoted strings removed: a jq or perl program is one argument, not shell syntax. */
function blankSingleQuoted(raw: string): string {
  let out = "";
  let dq = false;
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (c === "\\") { out += c + (raw[i + 1] ?? ""); i++; continue; }
    if (c === '"') dq = !dq;
    if (c === "'" && !dq) {
      const j = raw.indexOf("'", i + 1);
      if (j < 0) { out += raw.slice(i); break; }
      // A quoted `.` is a command word (`'.' /dev/stdin` sources), never a program: keep it.
      out += raw.slice(i + 1, j) === "." ? "'.'" : "''";
      i = j;
      continue;
    }
    out += c;
  }
  return out;
}

/**
 * #4859: the text an in-place `perl -pi -e 's/OLD/NEW/' file` leaves in `file` is NEW, a program the file now holds. The
 * statement is blanked (its print word `echo` is text of the file, not a print on this line) only when NEW is itself an
 * inert print the file can run safely: it begins with a print word, has balanced quotes and no other shell syntax, and
 * once its quotes are gone holds no runner, `gh`, `issue` or `close` word (so `g""h i""ssue c""lose 5` and `bash -c "` stay).
 * Anything else, a program that is no single `s///`, a perl option other than `-i -p -n -l -0 -e`, or an `e` or `x` flag,
 * keeps its words: it is read as before.
 */
function withoutEditReplacements(raw: string): string {
  if (!/perl/.test(raw) || !/'/.test(raw) || !PRINT_STAGE.test(raw.replace(/["'\\]/g, ""))) return raw;
  return cutStatements(raw, (s, ctx) => {
    if (s.pipeBefore || s.pipeAfter || s.subst || /[<>]/.test(s.bare)) return false;
    const { words, head, at } = ctx.read(s);
    if (!head || head.meta || head.quoted || baseOf(head) !== "perl") return false;
    let program: ShellWord | undefined;
    for (let k = at + 1; k < words.length; k++) {
      const w = words[k];
      if (w.meta) return false;
      if (/^-[0pnl]*e$/.test(w.text)) { if (program || !words[k + 1]) return false; program = words[++k]; continue; }
      if (/^-[0pnl]*(?:i[\w.]*)?$/.test(w.text)) continue;
      if (/^-/.test(w.text)) return false;
    }
    const literals = s.text.match(/'[^']*'/g) ?? [];
    if (!program || literals.length !== 1 || literals[0] !== `'${program.text}'`) return false;
    const m = /^s\/((?:[^\/\\]|\\.)*)\/([^\/\\]*)\/([gimsu]*)$/.exec(program.text);
    if (!m || /\(\?\??\{/.test(m[1])) return false;
    const replacement = m[2];
    // Letters, digits, blanks, quotes and plain punctuation only; the double quotes balance.
    if (!/^[\w \t".,:+-]*$/.test(replacement) || (replacement.match(/"/g) ?? []).length % 2 !== 0) return false;
    if (!/^\s*(?:echo|printf|print)(?:\s|$)/.test(replacement)) return false;
    const flat = replacement.replace(/"/g, "");
    if (/\b(?:gh|issue|close|sh|bash|zsh|dash|ksh|ash|fish|csh|eval|source|exec|system|xargs|env|command|builtin|sudo|nohup|time)\b|^\s*\.\s/i.test(flat)) return false;
    return blankSingleQuoted(s.text);
  });
}

/**
 * #4945: a `cat` heredoc whose body holds no substitution is data written out, never run text. Its body lines are
 * not commands: a markdown `# heading` line reads as an expansion head. The `<<EOF`, the body and the closing
 * delimiter are cut, leaving `cat > f`. A delimiter that is not the line's end (`cat <<EOF | sh`), a second
 * heredoc on the line, and a `cat` opened inside a substitution all keep the text. A body holding a `$(` or backtick
 * is cut to those substitutions alone when its delimiter is unquoted (#5080, `heredocSubstitutions`); a quoted one keeps the text.
 */
function withoutDataHeredocs(raw: string): string {
  if (!raw.includes("<<")) return raw;
  const lines = withoutSubstitutionHeredocBodies(raw).split("\n");
  const out: string[] = [];
  let openers = 0;
  for (let n = 0; n < lines.length; n++) {
    const line = lines[n];
    // Each opener scans on for its closer: past 100 openers the rest is kept as written (a line of that shape is read, not cut), so the scan stays linear.
    const m = openers < 100 ? catHeredocOpener(line) : null;
    if (!m) { out.push(line); continue; }
    openers++;
    const strip = (l: string) => (m.dash ? l.replace(/^\t+/, "") : l);
    let end = -1;
    for (let k = n + 1; k < lines.length; k++) if (strip(lines[k]) === m.delimiter) { end = k; break; }
    const body = end < 0 ? [] : lines.slice(n + 1, end);
    const sep = Math.max(m.head.lastIndexOf(";"), m.head.lastIndexOf("&"), m.head.lastIndexOf("|"));
    const outside = [m.head.slice(0, sep + 1), ...lines.slice(0, n), ...lines.slice(end + 1)].join("\n");
    // #5182: a body written to a file no other line names (or only printed) is text whatever words it holds; only a substitution the heredoc itself expands (an unescaped `$(` or backtick, in an unquoted one) keeps it.
    if (end >= 0 && writesOnlyAFileNoOtherLineNames(m, outside)) {
      if (body.some(l => /\$\(|`/.test(m.quoted ? "" : l.replace(/\\[\s\S]/g, "")))) { out.push(line); continue; }
      out.push(m.head);
      n = end;
      continue;
    }
    // A body a later `bash f` may run is read as before: it builds no text (no print, no runner word), holds no substitution, and no line opens with an expansion or a glob (only a `#` line does here).
    if (end < 0 || body.some(l => /\$\(|`/.test(l) || PRINT_STAGE.test(l.replace(/["'\\]/g, "")) || TEXT_RUNNER.test(l.replace(/["'\\]/g, "")) || /^\s*[^\s#]*[$*?[{()~]/.test(l))) { out.push(line); continue; }
    out.push(m.head);
    n = end;
  }
  return out.join("\n");
}

/**
 * A line whose last stage is `cat` (or `cat > file`) opening one heredoc, as a character walk rather than one pattern (no
 * backtracking): the stage after the last `;`, `&` or `|`, then `<<`, an optional `-`, a delimiter, and the line's end.
 * `x=$(cat <<EOF`, `{ cat <<EOF`, a second `<<` and a delimiter followed by anything are not read here.
 */
function catHeredocOpener(line: string): { head: string; dash: boolean; delimiter: string; quoted: boolean; target: string | null } | null {
  const at = line.lastIndexOf("<<");
  if (at < 0) return null;
  const head = line.slice(0, at);
  if (head.includes("<<")) return null;
  const tail = /^(-?)[ \t]*(['"]?)([A-Za-z_]\w*)\2[ \t]*$/.exec(line.slice(at + 2));
  if (!tail) return null;
  const sep = Math.max(head.lastIndexOf(";"), head.lastIndexOf("&"), head.lastIndexOf("|"));
  const stage = head.slice(sep + 1).trim();
  const redirect = /^cat[ \t]+>>?[ \t]*("[^"]*"|'[^']*'|[^\s<>|&;()'"]+)$/.exec(stage);
  if (stage !== "cat" && !redirect) return null;
  // The file the body is written to when it is spelled out (no expansion, no tilde), "" for a `cat` with no file, null for one this cannot name.
  const named = redirect ? redirect[1].replace(/^["']|["']$/g, "") : "";
  const target = named === "" ? "" : !/[$`~\\*?[{]/.test(named) ? named : null;
  return { head: head.trimEnd(), dash: tail[1] === "-", delimiter: tail[3], quoted: tail[2] !== "", target };
}

/**
 * #5182: whether a `cat` heredoc writes a file that nothing else in the command can run. A `cat` with no file prints the body
 * is read under the same rule on the other stages (a group or substitution around it is no inert stage). A file target is read only when it is spelled out
 * (no expansion, tilde, glob or `/dev`, `/proc` path), no other line names it (by its last path word, with or without its quotes
 * and backslashes), and every other stage is an inert command or a literal-argument run of `bun`, `node`, `deno` or `tsx`
 * (`runsNothingFrom`, `literalRunners`): a glob, a variable, a quoted split, a `cd`, a shell, `make` or `git` can all run it.
 */
function writesOnlyAFileNoOtherLineNames(m: { target: string | null }, outside: string): boolean {
  if (m.target === "") return runsNothingFrom(outside, true);
  if (m.target === null || /^\/(?:dev|proc)\//.test(m.target)) return false;
  const base = m.target.split("/").pop() ?? "";
  if (base === "" || base === "." || base === "..") return false;
  // A file a runner reads on its own (a manifest, a config, an env file, a hook, a dotfile, a makefile) is run without being named.
  if (/^\.|^(?:package\.json|bunfig\.toml|tsconfig\.json|Makefile|makefile|GNUmakefile|Dockerfile|Justfile)$|rc$/.test(base) || /(?:^|\/)\.(?:git|husky)\//.test(m.target)) return false;
  if (outside.includes(base) || outside.replace(/["'\\]/g, "").includes(base)) return false;
  return runsNothingFrom(outside, true);
}

/**
 * #5080: an unquoted `cat` heredoc runs only its substitutions; the rest of each body line is data written to the file. A
 * body holding a `$(` or backtick has its body reduced to those spans (`heredocSubstitutions`), one per line, between the opener and the closer, so the clauses that read an unquoted heredoc (`dropDataHeredocBodies`, #4876) still see it. Every other
 * heredoc, and every text this does not read (a delimiter that is not the line's end, a second heredoc, a `cat` inside a
 * substitution, a quoted delimiter, a body `heredocSubstitutions` refuses), is returned as written. Read by `withoutDataHeredocs`
 * and, before any other reading, by `parseCloseTarget`: the other readers see the raw body lines too. It reads only where the text around
 * the heredoc runs nothing (`runsNothingFrom`): a file `bash f` runs is not data.
 */
function withoutSubstitutionHeredocBodies(raw: string): string {
  if (!raw.includes("<<") || !/\$\(|`/.test(raw)) return raw;
  const lines = raw.split("\n");
  const out: string[] = [];
  let openers = 0;
  for (let n = 0; n < lines.length; n++) {
    const m = openers < 100 ? catHeredocOpener(lines[n]) : null;
    if (!m) { out.push(lines[n]); continue; }
    openers++;
    let end = -1;
    for (let k = n + 1; k < lines.length; k++) if ((m.dash ? lines[k].replace(/^\t+/, "") : lines[k]) === m.delimiter) { end = k; break; }
    const body = end < 0 ? [] : lines.slice(n + 1, end);
    const sep = Math.max(m.head.lastIndexOf(";"), m.head.lastIndexOf("&"), m.head.lastIndexOf("|"));
    const outside = [m.head.slice(0, sep + 1), ...lines.slice(0, n), ...lines.slice(end + 1)].join("\n");
    const readable = end >= 0 && !m.quoted && body.some(l => /\$\(|`/.test(l));
    const spans = readable && (runsNothingFrom(outside) || writesOnlyAFileNoOtherLineNames(m, outside)) ? heredocSubstitutions(body.join("\n")) : null;
    // #5182: a body whose every `$(` or backtick is escaped runs nothing and spells no close: written to a file no other line names, it is dropped, so the line after the heredoc is read on its own.
    if (spans && spans.length === 0 && writesOnlyAFileNoOtherLineNames(m, outside)) { out.push(lines[n], lines[end]); n = end; continue; }
    if (!spans || spans.length === 0) { out.push(lines[n]); continue; }
    // #5394: spans that only read (`$(date -u +%H:%MZ)`) written where nothing on the line can run them (a `~` path included) are data: the heredoc is cut to its opener's stages, so the rest of the line reads as it does without one.
    // A line that names gh, or sets a variable before the heredoc (`PATH=/tmp/evil; cat > f <<EOF`, which `date` would then run under), keeps the heredoc as written.
    // `sort --compress-program=sh f` runs a program on the file, and `runsNothingFrom` reads `sort` as inert: a `sort` or a long option beside the heredoc keeps it as written.
    if (spans.every(idleSubstitution) && runsNothingFrom(outside) && !/\bgh\b|\bsort\b|--[a-z]/.test(outside) && !outside.split(/[;&|\n]/).some(st => /^\s*(?:export\s+)?[A-Za-z_]\w*=/.test(st))) { out.push(m.head); n = end; continue; }
    out.push(lines[n], ...spans, lines[end]);
    n = end;
  }
  return out.join("\n");
}

/** #5080: the commands that cannot run a file or text they are handed: the only heads the text around a cut heredoc may use. */
const INERT_HEADS = /^(?:echo|printf|ls|cat|true|false|test|date|mkdir|cp|mv|rm|touch|head|tail|wc|grep|sort|diff|pwd|cd|gh)$/;

/**
 * #5080: whether the text around an unquoted heredoc (its own line's earlier stages, and every other line) can run nothing
 * the heredoc wrote. Each stage must head with an inert command (`INERT_HEADS`, after any `NAME=word` assignments), and no
 * runner word, `<(`, substitution or backtick may stand in it: a body spelled past any word filter (a brace sequence, a
 * backslash-newline, an encoded string piped to a shell) is then never run by the text beside it. Anything else keeps the
 * body whole, as before. A stage is read after quotes and backslashes are gone, so a split spelling of a head does not pass.
 */
function runsNothingFrom(outside: string, literalRunners = false): boolean {
  if (/\$\(|`|<\(|>\(/.test(outside)) return false;
  for (const stage of outside.split(/[\n;&|]+/)) {
    const words = stage.replace(/["'\\]/g, "").trim().split(/\s+/).filter(w => w !== "" && !/^[A-Za-z_]\w*=\S*$/.test(w));
    // #5182: in the file-target reading, a glob or tilde anywhere (a `mv z* r.sh` that renames the file, a `cat z* > r.js`) or an assignment before a runner (`NODE_OPTIONS=--require=f node a.js`) can reach the written file without naming it.
    if (literalRunners && (/[*?[{~]/.test(stage) || (/^\s*[A-Za-z_]\w*=/.test(stage) && words.length > 0 && /^(?:bun|node|deno|tsx)$/.test(words[0])))) return false;
    if (words.length === 0) continue;
    // #5182: a script run by name, every argument a plain word (no flag, glob, expansion or shell word, each ending in a file extension), is no shell and runs no file the words do not spell.
    if (literalRunners && /^(?:bun|node|deno|tsx)$/.test(words[0]) && words.length > 1 && words.slice(1).every(w => /^[\w.\/@+:=,]*\.\w+$/.test(w) && !TEXT_RUNNER.test(` ${w} `))) continue;
    if (!INERT_HEADS.test(words[0]) || words.some(w => TEXT_RUNNER.test(` ${w} `))) return false;
  }
  return true;
}

/**
 * #5080: the `$(...)` and backtick spans (contents included) of an unquoted heredoc body, one per entry, as a character
 * walk (linear: each character is passed once). A `\$` or a backslash-backtick is data. Null keeps the whole body as text to
 * read: a span left open, a span glued to a word, or body text outside the spans that holds a `gh`, `issue` or `close` word (read with its quotes
 * and backslashes gone, so a split spelling counts), since a later `bash f` may run the file the body is written to.
 */
function heredocSubstitutions(body: string): string[] | null {
  const spans: string[] = [];
  let rest = "";
  let i = 0;
  while (i < body.length) {
    const c = body[i];
    if (c === "\\") { rest += body.slice(i, i + 2); i += 2; continue; }
    let close = -1;
    if (c === "$" && body[i + 1] === "(") close = scanParen(body, i + 2);
    else if (c === "`") close = scanBacktick(body, i + 1);
    else { rest += c; i++; continue; }
    if (close < 0) return null;
    // A span glued to a word (`$(x)h`, `g$(x)`) can spell a word of a close across the body: the text is kept whole.
    if (/[^\s]/.test(body[i - 1] ?? " ") && !/[(:]/.test(body[i - 1]) || /[^\s.,;:!?)]/.test(body[close + 1] ?? " ")) return null;
    spans.push(body.slice(i, close + 1));
    rest += " ";
    i = close + 1;
  }
  // A variable or `${}` expansion left in the body can hold any word of a close: kept whole too.
  if (/\$/.test(rest.replace(/\\[\s\S]/g, ""))) return null;
  if (/\b(?:gh|issue|close)\b/i.test(rest.replace(/["'\\]/g, ""))) return null;
  return spans;
}

/** Index of the `)` closing a `$(` whose contents begin at `from`, or -1. Quotes and nested parentheses are followed; a backslash skips a character. */
function scanParen(s: string, from: number): number {
  let depth = 1;
  let quote = "";
  for (let i = from; i < s.length; i++) {
    const c = s[i];
    if (c === "\\" && quote !== "'") { i++; continue; }
    if (quote) { if (c === quote) quote = ""; continue; }
    if (c === "'" || c === '"') quote = c;
    else if (c === "(") depth++;
    else if (c === ")" && --depth === 0) return i;
  }
  return -1;
}

/** Index of the backtick closing one whose contents begin at `from`, or -1. A backslash skips a character. */
function scanBacktick(s: string, from: number): number {
  for (let i = from; i < s.length; i++) {
    if (s[i] === "\\") { i++; continue; }
    if (s[i] === "`") return i;
  }
  return -1;
}

/** Whether a `<<` stands outside quotes: where one does not, no heredoc is opened. Unreadable quoting keeps the answer yes. */
function hasHeredocOperator(raw: string): boolean {
  if (!raw.includes("<<")) return false;
  let quote = "";
  let ansi = false;
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (quote === "'") { if (ansi && c === "\\") { i++; continue; } if (c === "'") { quote = ""; ansi = false; } continue; }
    if (c === "\\") { i++; continue; }
    // A `$(` or backtick inside double quotes opens a command line of its own, where a heredoc can be.
    if (quote === '"') { if (c === '"') quote = ""; else if (c === "`" || (c === "$" && raw[i + 1] === "(")) return true; continue; }
    if (c === "'" || c === '"') { ansi = c === "'" && raw[i - 1] === "$"; quote = c; continue; }
    if (c === "<" && raw[i + 1] === "<") return true;
  }
  return quote !== "";
}

const SCRIPT_SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "ash", "mksh"]);

/**
 * #4945: words that only name text are not text a shell runs.
 * (1) `bash run.sh 40 "echo this"`: the shell runs the script file; the words after it are arguments the script
 *     reads. A statement of one shell, a plain file operand and words that expand nothing keeps `bash run.sh`.
 * (2) `xargs -I{} sh -c 'echo {}; grep -n x {}'`: the shell runs a script typed in the line, and what it prints goes to
 *     the line's stdout (no pipe, no redirect, no substitution). The script is emptied when it is no built text itself.
 * A print piped in, or written to a file the line runs, is read as before.
 */
function withoutDataArguments(raw: string): string {
  // #5394: `bun <script file> '<text>'` is read below too, so a line naming bun is read as a line naming a shell is.
  if (!/\b(?:sh|bash|zsh|dash|ksh|ash|mksh|bun)\b/.test(raw)) return raw;
  return cutStatements(raw, (s, ctx) => {
    const { words, head, at } = ctx.read(s);
    // #5394: a `bun <script>` statement may end in `2>&1 | tail -1`: output sent only to a counter or an fd is read as nowhere (`outputStaysInert`); a write to a file stays refused.
    const bunQuiet = !!head && !head.meta && !head.quoted && baseOf(head) === "bun" && outputStaysInert(s, ctx)?.writes === false;
    if (!bunQuiet && (s.subst || s.pipeAfter || /[<>]/.test(s.bare))) return false;
    if (!head || head.meta || head.quoted) return false;
    if (SCRIPT_SHELLS.has(baseOf(head)) && !s.pipeBefore) {
      const operand = words[at + 1];
      if (!operand || operand.meta || !/^[\w.\/~+-]*\w$/.test(operand.text) || operand.text.startsWith("-")) return false;
      if (words.slice(at + 2).some(w => w.meta)) return false;
      // A word that could name a file the line wrote (`echo x > a; bash run.sh a`, quoted or not) stays. Only a quoted argument that is no file name is text the script reads.
      const rest = words.slice(at + 2);
      // An argument that pipes, redirects, substitutes or builds text itself (`'printf x | base64 -d | sh'`) is no data: the script may run it, so it stays.
      const isText = (w: ShellWord) => w.quoted && !/^[\w.\/~+-]+$/.test(w.text) && !/[|<>`;&]|\$\(/.test(w.text) && !runsBuiltText(w.text);
      return rest.some(isText) ? [head.text, operand.text, ...rest.filter(w => !isText(w)).map(w => w.text)].join(" ") : false;
    }
    // #5297: `bun <script file> … '<text>'` is `bash run.sh 'text'` (1): bun runs the file and the quoted text is an argument it reads. Only a single-quoted
    // word that pipes, redirects, substitutes or spells a close is no data; a `;`, an `echo` or a `bash` inside it is prose (`append … 'the echo text; bash -n is clean'`).
    if (baseOf(head) === "bun" && !s.pipeBefore) {
      const operand = words[at + 1];
      if (!operand || operand.text.startsWith("-") || !/\.(?:ts|js|mjs)$/.test(operand.text)) return false;
      const rest = words.slice(at + 2);
      // #5394: a word made only of single-quoted text is literal, whatever `$(` or backtick it quotes: the tokenizer marks it meta, no shell expands it.
      // Text with a statement that heads with a shell word (`'echo $(cat n); bash'`, pinned by #5297) is still refused: the script may hand it to one.
      const literal = (w: ShellWord) => w.quoted && w.open < 0 && !w.tick && s.text.includes(`'${w.text}'`) && !/(?:^|[;&|\n]\s*)(?:sh|bash|zsh|dash|ksh|ash|mksh|eval|source|exec)\b/.test(w.text);
      if (rest.some(w => w.meta && !literal(w))) return false;
      const data = rest.filter(w => literal(w) && !/^[\w.\/~+-]+$/.test(w.text) && !/[|]/.test(w.text) && !CLOSE_INVOCATION.test(w.text.replace(/\s+/g, " ")));
      return data.length > 0 ? data.reduce((t, w) => t.replace(`'${w.text}'`, "''"), s.text) : false;
    }
    if (!WRAPPERS.has(baseOf(head)) && !SCRIPT_SHELLS.has(baseOf(head))) return false;
    const j = words.findIndex((w, k) => k >= at && !w.meta && !w.quoted && SCRIPT_SHELLS.has(baseOf(w)) && words[k + 1]?.text === "-c" && !words[k + 1].quoted);
    if (j < 0 || words.length !== j + 3 || !words[j + 2].quoted) return false;
    const script = words[j + 2].text;
    if (script === "" || !s.text.includes(`'${script}'`) || /[<>`|]|\$\(/.test(script) || runsBuiltText(script)) return false;
    return s.text.replace(`'${script}'`, "''");
  });
}

/** The last word of `text` when it is one whole quoted string: where it starts and ends, its quote and what the quotes hold. Null for any other last word. */
function trailingQuoted(text: string): { start: number; end: number; quote: string; body: string } | null {
  let q = "";
  let wordStart = -1;
  let simple = false;
  let open = -1;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q === "'") { if (c === "'") q = ""; continue; }
    if (q === '"') { if (c === "\\") i++; else if (c === '"') q = ""; continue; }
    if (/\s/.test(c)) { wordStart = -1; simple = false; continue; }
    if (wordStart < 0) { wordStart = i; simple = c === "'" || c === '"'; open = i; if (simple) q = c; continue; }
    // Anything after the closing quote, or a backslash, makes the word a mixed one.
    simple = false;
    if (c === "\\") i++;
    else if (c === "'" || c === '"') q = c;
  }
  if (q !== "" || !simple || wordStart < 0) return null;
  const quote = text[open];
  return { start: open, end: text.length, quote, body: text.slice(open + 1, text.length - 1) };
}

/**
 * #5143: can the statement `o`, beside a literal script, write a file the literal could run, or run text a pipe hands it?
 * A statement with no pipe and no redirect is not asked (it is read as before). A piped one writes nothing when it has no
 * substitution or redirect and is a plain-named reader: a filter (`head`, `wc`, `grep`, ...) on any stage, a program that only
 * prints (`ls`, `cat`, `date`, ...) or a shell asked for its version on the first stage. A shell, wrapper, `tee`, `xargs`, `eval`
 * or any program not listed is read as one that writes or runs, so the literal stays.
 */
const PIPE_FILTERS = /^(?:head|tail|wc|sort|uniq|grep|egrep|fgrep|cut|tr|column)$/;
const PIPE_PRINTERS = /^(?:ls|cat|date|pwd|stat|id|uname|whoami|df|du|nproc)$/;
function pipeStageWritesNothing(o: Stmt, ctx: { read: (s: Stmt) => StmtWords }): boolean {
  if (/[<>]/.test(o.bare)) return false;
  // A statement cut out before this reading (a search, an inert print) leaves only its pipe behind.
  if (o.bare.trim() === "") return true;
  if (!o.pipeBefore && !o.pipeAfter) return true;
  if (o.subst) return false;
  const { words, head, at } = ctx.read(o);
  if (!head || head.meta || head.quoted || at !== 0) return false;
  const rest = words.slice(1);
  if (rest.some(w => w.meta)) return false;
  if (!o.pipeBefore && SCRIPT_SHELLS.has(baseOf(head))) return rest.length === 1 && /^--?version$/.test(rest[0].text);
  if (PIPE_FILTERS.test(head.text)) {
    // `sort -o FILE`, `sort --compress-program=sh` and `uniq IN OUT` write a file or run a program.
    if (/^(?:sort|uniq)$/.test(head.text) && rest.some(w => /^-[a-zA-Z]*o|^--[oc]/.test(w.text))) return false;
    // `rest` leaves the head out: a second operand is the OUT file.
    return !(head.text === "uniq" && rest.filter(w => !/^-./.test(w.text) || w.text === "-").length > 1);
  }
  return !o.pipeBefore && PIPE_PRINTERS.test(head.text);
}

/**
 * #4987: a script typed in the line is no text a print built. `bash -c '<literal>'`, `ssh host '<literal>'` and
 * `limactl shell vm -- bash -c "<literal>"` run the words between their quotes, and what that script prints goes to
 * the line's stdout (the statement has no pipe, redirect or substitution of its own). The literal is read on its own,
 * unquoted once, and is emptied when it builds and runs no text itself: no `|` into a shell, no file written, no
 * expansion the outer shell would make (a double-quoted literal holding an unescaped `$` or backtick keeps the line as it was).
 * Only a literal that ends the statement is read: `bash -c 'x' arg` stays, as before.
 */
function withoutLiteralScripts(raw: string): string {
  if (!/['"]/.test(raw)) return raw;
  return cutStatements(raw, (s, ctx) => {
    // #5143: input piped into the literal is read by its script (`echo ls | bash -c 'read l; $l'`), so it stays. Its output piped on is read by the next stage, checked below.
    if (s.pipeBefore || s.subst || /[<>]/.test(s.bare)) return false;
    // A literal may read or run a file another statement wrote (`printf x > f; bash -c 'sh f'`): that use is found by reading the literal's words, so the literal stays when any other statement writes a file or is a pipe stage that could run or write one.
    if (ctx.all.some(o => o !== s && !pipeStageWritesNothing(o, ctx))) return false;
    const lit = trailingQuoted(s.text.trimEnd());
    if (!lit) return false;
    const before = s.text.slice(0, lit.start).trim().split(/\s+/);
    if (before.some(w => !/^[\w@.\/=:,+{}-]+$/.test(w))) return false;
    const n = before.length;
    const viaShell = n >= 2 && before[n - 1] === "-c" && SCRIPT_SHELLS.has(before[n - 2].split("/").pop() ?? "");
    if (!viaShell && (before[0].split("/").pop() ?? "") !== "ssh") return false;
    // ssh runs its operand through the remote shell: a literal that is no `<shell> -c` script of its own keeps the #4964 reading (`ssh h 'echo a b sh'` stays ambiguous).
    if (!viaShell && !/\s-c\s/.test(lit.body)) return false;
    let script = lit.body;
    if (lit.quote === '"') {
      // An unescaped `$` or backtick is an expansion the outer shell makes before the script runs.
      for (let i = 0; i < script.length; i++) {
        if (script[i] === "\\") i++;
        else if (script[i] === "$" || script[i] === "`") return false;
      }
      script = script.replace(/\\(["\\$`])/g, "$1");
    }
    if (script === "" || /[<>|`]/.test(script) || runsBuiltText(script)) return false;
    return s.text.slice(0, lit.start) + "''";
  });
}

const TEXT_RUNNER_NAMED = new RegExp(TEXT_RUNNER.source.replace("(?:sh|", "(?<name>sh|"), "g");

/**
 * #4964: does `flat` (the line with its quotes and backslashes removed) hold a shell name a shell would run?
 * A name outside quotes counts as before. Inside quoted text it counts only where a command can begin:
 * the first word of the text, or after `;`, `&`, `|`, `(`, a backtick, `{`, a newline, a shell keyword,
 * a wrapper or a flag word. After a plain word of prose it is text. The operand of `-c`, ssh's remote
 * command and a double-quoted string holding `$(` or a backtick are read whole, as code.
 */
function printsText(before: string): boolean {
  // The command word of the last command in `before` (assignments skipped) is echo, printf or print.
  const words = before.slice(Math.max(before.lastIndexOf(";"), before.lastIndexOf("&"), before.lastIndexOf("|"), before.lastIndexOf("("), before.lastIndexOf("`"), before.lastIndexOf("{"), before.lastIndexOf("\n")) + 1).split(/\s+/).filter(Boolean);
  const head = words.find(w => !ASSIGNMENT.test(w));
  return head !== undefined && /^(?:echo|printf|print)$/.test(head.split("/").pop() ?? "");
}

/** The words of the last statement in `before` (outside quotes, a statement starts after `;`, `&`, `|`, `(`, a backtick, `{` or a newline), quotes kept in their word. */
function lastStatementWords(before: string): string[] {
  let q = "";
  let start = 0;
  for (let i = 0; i < before.length; i++) {
    const c = before[i];
    if (q === "'") { if (c === "'") q = ""; continue; }
    if (c === "\\") { i++; continue; }
    if (q === '"') { if (c === '"') q = ""; continue; }
    if (c === "'" || c === '"') { q = c; continue; }
    if (/[;&|(`{\n]/.test(c)) start = i + 1;
  }
  const words: string[] = [];
  let word = "";
  q = "";
  for (const c of before.slice(start)) {
    if (q) { word += c; if (c === q) q = ""; continue; }
    if (c === "'" || c === '"') { q = c; word += c; continue; }
    if (/\s/.test(c)) { if (word) words.push(word); word = ""; continue; }
    word += c;
  }
  if (word) words.push(word);
  return words;
}

// gh's own flags whose value is free text, per subcommand (`gh issue close -c` is --comment: a note, never a shell's -c).
const GH_TEXT_FLAGS: Record<string, RegExp> = {
  "issue close": /^(?:-c|--comment)$/,
  "pr close": /^(?:-c|--comment)$/,
  "issue comment": /^(?:-b|--body)$/,
  "pr comment": /^(?:-b|--body)$/,
  "issue create": /^(?:-t|--title|-b|--body)$/,
  "pr create": /^(?:-t|--title|-b|--body)$/,
  "issue edit": /^(?:-t|--title|-b|--body)$/,
  "pr edit": /^(?:-t|--title|-b|--body)$/,
  "pr merge": /^(?:-t|--subject|-b|--body)$/,
};

/** #4968: is the quoted text that follows `before` the value of one of gh's own free-text flags (`--comment "…"`, `-c "…"`)? */
function isGhTextArgument(before: string): boolean {
  const words = lastStatementWords(before.replace(/=$/, " "));
  // `GH_HOST=h gh …`, `sudo gh …`, `env X=1 gh …`: step over assignments and wrappers to the gh word.
  let g = 0;
  while (g < words.length && (ASSIGNMENT.test(words[g]) || WRAPPERS.has(words[g]))) g++;
  if (g >= words.length || (words[g].split("/").pop() ?? "") !== "gh") return false;
  // gh's global flags may stand before the subcommand, a value apiece (`gh -R o/r issue close`, `--repo=o/r`).
  const rest = words.slice(g + 1);
  const sub: string[] = [];
  for (let i = 0; i < rest.length - 1; i++) {
    const w = rest[i];
    if (/^(?:-R|--repo|--hostname)$/.test(w)) { if (sub.length < 2) i++; continue; }
    if (!w.startsWith("-")) sub.push(w);
  }
  const flag = rest[rest.length - 1];
  const re = GH_TEXT_FLAGS[`${sub[0]} ${sub[1]}`];
  return !!re && sub.length >= 2 && re.test(flag);
}

/**
 * #4968: `flat` holds a print whose text spans `[from, end)` and the line redirects output to a file. Can nothing on the line run that file?
 * Yes only when every redirect outside the text (`>f`, `>>f`, `&>f`, `>&f`, `2>f`) names a plain literal file that is no script, dotfile, git hook
 * or system path (a later session runs those), no other word of the line names it unless a reader names it (`tail -1 n.log | cut -c1-80`), and nothing
 * else can reach it: no `$`, glob, brace, backtick or `(` outside the text, and no backslash-newline joining words. Anything unreadable says no.
 */
function writtenFileRunsNowhere(raw: string, flat: string, from: number, end: number): boolean {
  if (/\\\n/.test(raw)) return false;
  const rest = `${flat.slice(0, from)} ${flat.slice(end)}`;
  if (/[$`*?[(){}]/.test(rest)) return false;
  const targets: string[] = [];
  // A descriptor copy (`2>&1`, `>&2`, `>&-`) writes no file; every other `>` is a redirect with a target word.
  const others = rest.replace(/\d*>&(?:\d+|-)(?![\w./])/g, " ").replace(/(?:\d*|&)>>?&?\s*([^\s;&|<>]+)/g, (_m, t) => {
    targets.push(t);
    return " ";
  });
  if (/>/.test(others) || /</.test(others)) return false;
  const files = targets.filter(t => !/^\/dev\/(?:null|stdout|stderr|fd\/\d+)$/.test(t));
  const base = (t: string) => t.split("/").pop()!;
  if (files.some(t => base(t) === "" || base(t).startsWith(".") || /\.(?:sh|bash|zsh|ksh|dash|command)$/i.test(t) || /(?:^|\/)(?:\.git|hooks|bin|sbin|etc|cron[^/]*)\//.test(t))) return false;
  // A pipeline that names the file may only read it: every command of it is a reader, never a runner or an unknown program.
  const parts = others.split(/&&|\|\||[;&\n]/);
  const heads = parts.map(ch => ch.split("|").map(c => c.trim().split(/\s+/).filter(w => !ASSIGNMENT.test(w))[0] ?? ""));
  const readers = /^(?:cat|tail|head|wc|grep|cut|uniq|ls|stat|rm|diff|cmp|file|test|tr|jq|echo|printf)$/;
  return files.every(t => parts.every((chunk, i) => !chunk.toLowerCase().includes(base(t).toLowerCase()) || heads[i].every(h => readers.test(h))));
}


/**
 * #5370: the `[from, to]` offsets of every `$( )` and backtick substitution in the body of a double-quoted print argument, or null when one cannot be
 * placed exactly: it is not closed, or it holds a quote, a backslash, a comment, a `${ }`, a heredoc or a `case` (each hides where it ends, as in
 * `withoutInertPrints`). Everything outside them is data the print writes; a substitution is code, and the caller reads it as code.
 */
function printDataSubstitutions(body: string): Array<[number, number]> | null {
  const out: Array<[number, number]> = [];
  for (let k = 0; k < body.length; k++) {
    let end = -1;
    if (body[k] === "`") end = body.indexOf("`", k + 1);
    else if (body[k] === "$" && body[k + 1] === "(") end = closingParen(body, k + 1);
    else continue;
    if (end < 0) return null;
    if (/["'\\#]|\$\{|<<|(?:^|[^\w-])case(?![\w-])/.test(body.slice(k + 1, end))) return null;
    out.push([k, end]);
    k = end;
  }
  return out;
}

function holdsRunner(raw: string, flat: string): boolean {
  // Walk `raw` as `.replace(/["'\\]/g, "")` does, noting for each kept character the flat index where its prose quote began (-1: not prose).
  const seg: number[] = [];
  const ghText = new Set<number>();
  // #5370: a double-quoted argument of a print that holds `$( )` is data around its substitutions: only the substitutions are code.
  // `printData` maps the flat start of each such string to its flat end; `dataMask` marks every flat index inside one; `substAt` the raw indexes of its substitutions.
  const printData = new Map<number, number>();
  const dataMask: boolean[] = [];
  const substAt = new Set<number>();
  let q = "";
  let proseFrom = -1;
  let printStart = -1;
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    // A backslash outside single quotes escapes the next character (a quote or another backslash included); flat drops both.
    if (c === "\\") { if (q !== "'" && /["'\\]/.test(raw[i + 1] ?? "")) i++; continue; }
    if (q === "" && (c === '"' || c === "'")) {
      q = c;
      let j = i + 1;
      while (j < raw.length && raw[j] !== q) j += q === '"' && raw[j] === "\\" ? 2 : 1;
      const body = raw.slice(i + 1, j);
      const before = raw.slice(0, i);
      // #4968: the value of gh's own comment/body/title flag is a note gh posts: a double-quoted one holding `$(` or a backtick is still built text.
      const ghNote = isGhTextArgument(before);
      const built = q === '"' && /\$\(|`/.test(body);
      const otherCode = (!ghNote && /(?:^|\s)-[A-Za-z]*c\s+$/.test(before))
        || /(?:^|[;&|(`\n]\s*)(?:\S*\/)?ssh\s[^;&|`\n]*$/.test(before);
      // #5370: the data of a print argument is read as data around its substitutions, when every substitution can be placed exactly.
      const stmt = lastStatementWords(before);
      const substitutions = built && !otherCode && !ghNote && j < raw.length && /^(?:echo|printf|print)$/.test((stmt.find(w => !ASSIGNMENT.test(w)) ?? "").split("/").pop() ?? "") ? printDataSubstitutions(body) : null;
      const printData0 = substitutions !== null;
      if (substitutions) {
        for (const [from, to] of substitutions) for (let m = from; m <= to; m++) substAt.add(i + 1 + m);
        printStart = seg.length;
      }
      const code = built || otherCode;
      proseFrom = code && !printData0 ? -1 : seg.length;
      if (ghNote && !code) ghText.add(seg.length);
      continue;
    }
    if (c === q) {
      if (printStart >= 0) { printData.set(printStart, seg.length); for (let m = printStart; m < seg.length; m++) dataMask[m] = true; printStart = -1; }
      q = ""; proseFrom = -1; continue;
    }
    if (c === '"' || c === "'") continue; // the other quote inside a quote: flat drops it too
    seg.push(q === "" ? -1 : printStart >= 0 && substAt.has(i) ? -1 : proseFrom);
  }
  if (seg.length !== flat.length) return TEXT_RUNNER.test(flat);
  TEXT_RUNNER_NAMED.lastIndex = 0;
  for (let m = TEXT_RUNNER_NAMED.exec(flat); m; m = TEXT_RUNNER_NAMED.exec(flat)) {
    const nameStart = m.index + m[0].length - m.groups!.name.length;
    const from = seg[nameStart];
    if (from < 0) return true;
    // #4968: gh's comment text is posted, never run: a name or a separator in it is text (a `$(` or backtick one is code, above).
    if (ghText.has(from)) continue;
    // Text that is an argument of a print command is printed, never run: a separator inside it is literal (`echo "Done; bash x.sh"`).
    // Not when the line writes a file (`echo 'cd x\nbash y' > r.sh; ./r.sh`): the text may be a script that a later command runs.
    // #4968: a file-writing line keeps the exemption when no later command can run what it wrote (`echo "Done; bash x.sh" > log`).
    // #5370: the other quoted print arguments that hold a substitution are blanked for that reading: their `$( )` is read above, as code.
    const end = printData.get(from) ?? seg.lastIndexOf(from) + 1;
    const unmasked = dataMask.length === 0 ? flat : flat.split("").map((ch, k) => (dataMask[k] && (k < from || k >= end) ? " " : ch)).join("");
    if ((printData.has(from) || printsText(flat.slice(0, from))) && (!flat.includes(">") || writtenFileRunsNowhere(raw, unmasked, from, end))) continue;
    // #5370 review: a print's data with a substitution, on a line that writes a file a later command may run, is read as main reads it: a name in it is code.
    // Only a later command that runs a path (`./r.sh`, `/tmp/r.sh`, `~/r.sh`) is read so: `bash -n r.sh` runs nothing, and the tokenizer reads it on its own.
    if (printData.has(from) && flat.includes(">") && /[;&|\n]\s*(?:\.{1,2}\/|\/|~\/)[^\s;&|]/.test(flat.slice(end))) return true;
    // The word the name ends (`/bin/sh` is the command word `/bin/sh`), then what stands before it.
    let w = nameStart;
    while (w > from && !/[\s;&|(`{]/.test(flat[w - 1])) w--;
    let p = w - 1;
    while (p >= from && /[ \t]/.test(flat[p])) p--;
    // First word of the text: a command, unless the text is an argument of a print command (`echo "eval results are in"`).
    if (p < from) { if (!printsText(flat.slice(0, from))) return true; continue; }
    if (/[;&|(`{\n]/.test(flat[p])) return true;
    let s = p;
    while (s > from && !/\s/.test(flat[s - 1])) s--;
    const prior = flat.slice(s, p + 1);
    if (prior.startsWith("-") || WRAPPERS.has(prior)) return true;
    // The words from the last command separator up to the name: assignments and redirections may stand before the command word,
    // and after a wrapper its flags, their arguments and a duration (`sudo -u x bash`, `timeout 5 bash`, `env FOO=1 bash`).
    let c0 = w;
    // `&` and `|` of a redirection (`2>&1`, `&>f`, `>|f`) join a word; a `{` word is the group keyword, read among the words.
    while (c0 > from && !(/[;&|(`\n]/.test(flat[c0 - 1]) && !(/[&|]/.test(flat[c0 - 1]) && (/[<>]/.test(flat[c0 - 2] ?? "") || flat[c0] === ">")))) c0--;
    let wrapped = false;
    let afterFlag = false;
    let reads = true;
    for (const word of flat.slice(c0, w).split(/\s+/).filter(Boolean)) {
      if (ASSIGNMENT.test(word) || /^\d*[<>]/.test(word)) { afterFlag = false; continue; }
      if (!wrapped) { if (!WRAPPERS.has(word.split("/").pop() ?? "")) { reads = false; break; } wrapped = true; continue; }
      if (word.startsWith("-")) { afterFlag = true; continue; }
      if (afterFlag) { afterFlag = false; continue; }
      if (!/^\d+[smhd]?$/.test(word) && !WRAPPERS.has(word)) { reads = false; break; }
    }
    if (reads) return true;
  }
  return false;
}

/** Programs that only read what a pipe hands them: they run none of it, and their own output goes to the terminal. */
const PIPE_READERS = /^(?:wc|grep|egrep|fgrep|cat|head|tail|cut)$/;

/**
 * #5191: a statement that is a print (`echo`, `printf`, `print`) heading a pipeline whose other stages are all pipe readers
 * (`echo "$files" | wc -w`) hands what it prints to no shell, no `eval` and no file. Returns the line with each such statement
 * replaced by `:` and every other statement as it was, so those are read exactly as before. Conservative: a print word anywhere
 * but a stage head (inside a quoted string, a substitution, a heredoc), a redirect on any stage of that pipeline, or a stage
 * that is no reader leaves that statement as it was; a line that sources, evals, execs or defines a function is returned whole.
 */
function withoutReaderPrints(raw: string): string {
  if (raw.includes("<<") || raw.includes("|&")) return raw;
  const stages: { text: string; sep: string }[] = [];
  let cur = "";
  let sep = "";
  let q = "";
  let depth = 0;
  let tick = false;
  const split = (next: string) => { stages.push({ text: cur, sep }); cur = ""; sep = next; };
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    // A backslash is literal inside single quotes: `'a\'` ends at the second quote.
    if (q === "'") { cur += c; if (c === "'") q = ""; continue; }
    if (c === "\\") { cur += c + (raw[++i] ?? ""); continue; }
    if (q) { cur += c; if (c === q) q = ""; continue; }
    if (c === '"' || c === "'") { q = c; cur += c; continue; }
    if (c === "`") tick = !tick;
    else if (c === "(" || c === "{") depth++;
    else if (c === ")" || c === "}") depth--;
    if (depth > 0 || tick || depth < 0) { cur += c; continue; }
    if (c === "|") { if (raw[i + 1] === "|") { i++; split("||"); } else split("|"); continue; }
    if (c === ";" || c === "\n") { split(";"); continue; }
    if (c === "&") {
      // `2>&1`, `>&2` and `&>file` are redirections, not separators.
      if (/[<>]/.test(raw[i - 1] ?? "") || raw[i + 1] === ">") { cur += c; continue; }
      if (raw[i + 1] === "&") { i++; split("&&"); } else split("&");
      continue;
    }
    cur += c;
  }
  if (q || depth !== 0 || tick) return raw;
  split("");
  const heads = stages.map(s => (s.text.trim().split(/\s+/).filter(w => !ASSIGNMENT.test(w))[0] ?? ""));
  // A stage that sources a file, evals text, or defines a function runs what it is handed: that line keeps the old reading, as every test of it expects.
  // #5384: a definition whose name is no other stage's head (`ids() { jq … "$1"; }; … | wc -w`) shadows nothing a pipe reader or a shell runs; one named like another stage's head (a reader, a shell, the print itself) keeps the old reading.
  const definedName = (t: string) => /^\s*(?:function\s+)?([A-Za-z_][\w.:-]*)\s*(?:\(\s*\)\s*)?\{/.exec(t)?.[1] ?? null;
  const isDefinition = (t: string) => /^\s*(?:function\s|[A-Za-z_][\w.:-]*\s*\(\s*\))/.test(t);
  const shadows = (t: string) => { const name = definedName(t); return name === null || stages.some(o => o.text !== t && (o.text.trim().split(/\s+/).filter(w => !ASSIGNMENT.test(w))[0] ?? "").replace(/["'\\]/g, "") === name); };
  if (stages.some(s => s.text.replace(/["'\\]/g, "").split(/[\s(){}]+/).some(w => /^(?:\.|source|eval|exec|builtin|command)$/.test(w)) || (isDefinition(s.text) && shadows(s.text)))) return raw;
  // A head that expands (`$X`, `$(which gh)`, a backtick) runs text this function cannot read: the line keeps the old reading.
  if (heads.some(h => /[$`]/.test(h))) return raw;
  // The shell removes quotes and backslashes first: `p\rintf` and `"echo"` are prints.
  const bare = (h: string) => h.replace(/["'\\]/g, "");
  const printAt = heads.map(h => /^(?:echo|printf|print)$/.test(bare(h)));
  const printCount = printAt.filter(Boolean).length;
  if (printCount === 0 || printCount !== (raw.replace(/["'\\]/g, "").match(/\b(?:echo|printf|print)\b/g) ?? []).length) return raw;
  // One statement is a print stage plus the reader stages piped after it; it drops out only when every check holds.
  const exempt = new Set<number>();
  stages.forEach((s, k) => {
    if (!printAt[k] || s.sep === "|" || /[<>]/.test(s.text)) return;
    // A substitution in the print's own text runs inside it: `echo "$(bash x)" | wc` runs bash.
    if (/\$\(|`/.test(s.text)) return;
    // `printf -v VAR` stores its text in a variable a later command can run.
    if (s.text.trim().split(/\s+/).slice(1).some(w => /^-v/.test(w))) return;
    let end = k + 1;
    while (end < stages.length && stages[end].sep === "|") end++;
    if (end === k + 1) return;
    // A reader is a bare name (`./cat` is any program), and its words hold no redirect and no expansion: `wc $(bash)` hands the pipe to bash.
    if (!stages.slice(k + 1, end).every((r, j) => PIPE_READERS.test(heads[k + 1 + j]) && r.text.trim().startsWith(heads[k + 1 + j]) && !/[<>$`]/.test(r.text))) return;
    for (let j = k; j < end; j++) exempt.add(j);
  });
  if (exempt.size === 0) return raw;
  let out = "";
  stages.forEach((s, k) => {
    if (exempt.has(k) && stages[k].sep === "|") return;
    out += s.sep;
    out += exempt.has(k) ? " :" : s.text;
  });
  return out;
}

/**
 * #5313: an awk program that only prints fields of its input (`{print}`, `{print $1}`, `{print $5, $9}`, `{print $NF}`). Its `print` forwards what
 * it reads and builds no text, so it is no print stage: `sh ./run.sh | awk '{print $1}'` hands nothing built on this line to a shell. A program with
 * any other statement, a string, a redirect or a pipe is left as it is.
 */
function withoutFieldPrintAwk(text: string): string {
  return text.replace(/\b((?:g|m|n)?awk\s+(?:-F\s*\S+\s+)?)'\{\s*print(?:\s+\$(?:\d+|NF)(?:\s*,\s*\$(?:\d+|NF))*)?\s*\}'/g, "$1'{ }'");
}

/**
 * #5370: the text without its comment lines: a line whose first word starts with `#`, outside any quote. A comment runs nothing, yet its `#`
 * reads as a command head the guard cannot place, and an apostrophe in it (`# the row's perl`) opens a quote that swallows the lines after it.
 * A `#` inside quotes (a multi-line string) and a trailing comment after a command are left as they are.
 */
function withoutCommentLines(text: string): string {
  // A `$'..'` string follows quoting rules this walk does not model: such a line is read as it was.
  if (!text.includes("#") || text.includes("$'")) return text;
  // A heredoc body is data: it is copied as it is, whatever it holds, up to its delimiter line.
  const pending: Array<{ delim: string; dash: boolean }> = [];
  let out = "";
  let q = "";
  let lineStart = true;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q === "'") { out += c; if (c === "'") q = ""; lineStart = false; continue; }
    if (c === "\\") { out += c + (text[i + 1] ?? ""); i++; lineStart = false; continue; }
    if (q === '"') { out += c; if (c === '"') q = ""; lineStart = false; continue; }
    if (c === "<" && text[i + 1] === "<") {
      if (text[i + 2] === "<") { out += "<<<"; i += 2; lineStart = false; continue; }
      const m = /^<<(-?)[ \t]*(['"]?)([A-Za-z_]\w*)\2/.exec(text.slice(i, i + 200));
      if (m) { pending.push({ delim: m[3], dash: m[1] === "-" }); out += m[0]; i += m[0].length - 1; lineStart = false; continue; }
    }
    if (c === "\n" && pending.length > 0) {
      out += c;
      while (pending.length > 0 && i + 1 < text.length) {
        let e = text.indexOf("\n", i + 1);
        if (e < 0) e = text.length;
        const line = text.slice(i + 1, e);
        out += text.slice(i + 1, Math.min(e + 1, text.length));
        i = e;
        const { delim, dash } = pending[0];
        if ((dash ? line.replace(/^\t+/, "") : line) === delim) pending.shift();
      }
      lineStart = true;
      continue;
    }
    if (lineStart && c === "#") { while (i + 1 < text.length && text[i + 1] !== "\n") i++; continue; }
    if (c === "\n") lineStart = true;
    else if (c !== " " && c !== "\t") lineStart = false;
    if (c === "'" || c === '"') q = c;
    out += c;
  }
  return out;
}

/**
 * #5384: a quoted heredoc handed to a shell that reads its script from stdin (`bash -s`, alone or as an ssh operand) is a literal script
 * typed in the line: nothing the line built is in it. When that script, read as a command line of its own, builds and runs no text
 * (`runsBuiltText`: its prints only print, no pipe into a shell, no eval, no file it writes and then runs), the `<<'EOF' … EOF`
 * is cut and the opener stays, so the prints inside it are no text the line runs. A heredoc that is not quoted (its body is expanded by this
 * shell first), an opener that is anything but `<shell> -s`, and a body that runs built text are returned as written.
 */
function withoutPrintingScriptHeredocs(raw: string): string {
  if (!raw.includes("<<")) return raw;
  const lines = raw.split("\n");
  const out: string[] = [];
  let openers = 0;
  for (let n = 0; n < lines.length; n++) {
    const line = lines[n];
    const at = line.indexOf("<<");
    const m = at >= 0 && openers < 100 ? /^<<(-?)[ \t]*(['"])([A-Za-z_]\w*)\2(?![\w'"])/.exec(line.slice(at)) : null;
    if (!m || line.slice(at + m[0].length).includes("<<")) { out.push(line); continue; }
    openers++;
    const before = lines.slice(0, n).concat(line.slice(0, at)).join("\n");
    const stage = line.slice(0, at).split(/[;&|]/).pop() ?? "";
    if (!/(?:^|[\s'"])(?:bash|sh|zsh|dash|ksh)[ \t]+-s['"]?[ \t]*$/.test(stage) || before.includes("<<") || tokenizeShell(before) === null) { out.push(line); continue; }
    const strip = (l: string) => (m[1] === "-" ? l.replace(/^\t+/, "") : l);
    let end = -1;
    for (let k = n + 1; k < lines.length; k++) if (strip(lines[k]) === m[3]) { end = k; break; }
    if (end < 0) { out.push(line); continue; }
    const body = lines.slice(n + 1, end).join("\n");
    if (body.trim() === "" || runsBuiltText(body)) { out.push(line); continue; }
    // What the script prints goes to the terminal: the opener sends it nowhere a shell reads (only plain readers after it), the body writes no file
    // a later statement could run, and the opener is no part of a group or substitution whose output is read on.
    const noFile = (t: string) => t.replace(/\d*>&\d+|\d*>[ \t]*\/dev\/null/g, "");
    const piped = noFile(line.slice(at + m[0].length)).split("|");
    if (piped[0].trim() !== "" || piped.slice(1).some(p => !/^(?:head|tail|wc|grep|cat|cut|sort|uniq)$/.test(p.trim().split(/\s+/)[0] ?? "") || /[<>$`;&(){}]/.test(p))) { out.push(line); continue; }
    if (noFile(body).includes(">") || /\$\(|[`({]/.test(before)) { out.push(line); continue; }
    out.push(line.slice(0, at) + line.slice(at + m[0].length));
    n = end;
  }
  return out.join("\n");
}

export function runsBuiltText(text: string): boolean {
  if (!runsBuiltTextAsWritten(text)) return false;
  // #5405: a line that runs text only inside a literal `bash -c "…"` is also read as that script on its own: a print there that flows to no shell clears it.
  const unwrapped = withoutLiteralShellWrappers(text);
  return unwrapped === text || runsBuiltTextAsWritten(unwrapped);
}

function runsBuiltTextAsWritten(text: string): boolean {
  const raw = withoutEditReplacements(withoutDataFileWrites(withoutInterpreterPrints(withoutInertPrints(withoutLiteralScripts(withoutDataArguments(withoutDataHeredocs(withoutFieldPrintAwk(withoutCommentLines(withoutPrintingScriptHeredocs(text))))))))));
  // The shell removes quotes and backslashes before it runs a word: read the line as it will be run.
  const flat = raw.replace(/["'\\]/g, "");
  if (!PRINT_STAGE.test(flat)) return false;
  // #5191: a statement that prints into bare pipe readers is read as `:`; every other statement is read as on main.
  const text2 = withoutReaderPrints(raw);
  const flat2 = text2.replace(/["'\\]/g, "");
  if (!PRINT_STAGE.test(flat2)) return false;
  if (holdsRunner(text2, flat2)) return true;
  // `source` spelled `.` is read outside single quotes: `jq 'select(. as $x | …)'` holds a jq dot, not a sourcing one (#4810).
  // An escaped backtick is a literal one (a markdown code span in a heredoc body), and a backslash pair is one backslash: neither heads a command.
  if (sourcesWithDot(blankEscapedOutsideBackticks(blankSingleQuoted(text2)).replace(/["'\\]/g, ""))) return true;
  return (tokenizeShell(text2, true) ?? []).some(cmd => {
    let words = commandWords([...cmd]);
    // #4921: `name() { body; }` defines a function: `name()` is no command head (its parentheses read as meta), and the body reads like any command list.
    const defLen = words.length && /^[A-Za-z_][\w.:-]*\(\s*\)$/.test(words[0].text) ? 1 : words.length > 1 && /^[A-Za-z_][\w.:-]*$/.test(words[0].text) && /^\(\s*\)$/.test(words[1].text) ? 2 : 0;
    if (defLen && words[defLen]?.text === "{") {
      const body = commandWords(words.slice(defLen + 1));
      // A body opening with a compound keyword (`case`, `for` …) is not read here: it reads as running built text, as main reads every definition.
      if (body[0] && !body[0].meta && /^(case|for|select|while|until|if)$/.test(body[0].text)) return true;
      words = body;
    }
    let i = 0;
    // #4958: the tokenizer marks a bare unquoted `{` meta (brace expansion), yet alone it is the group keyword, as `(` is for a subshell: step over it. A word that only starts with `{` (`{a,b}`, `${x}`) stays meta.
    while (i < words.length && SHELL_KEYWORDS.has(words[i].text) && (!words[i].meta || (words[i].text === "{" && !words[i].quoted))) i++;
    // #4873: assignments after a loop keyword (`do s=$(gh api …)`) are stepped over like leading ones: the substitution only reads into a variable.
    if (i > 0 && i < words.length) { words = commandWords(words.slice(i)); i = 0; }
    const head = words[i];
    if (head && !head.meta && WRAPPERS.has(baseOf(head))) { const wrapped = words.slice(i + 1).find(w => !/^-/.test(w.text) && w.text !== "{}" && !/^\d+[smhd]?$/.test(w.text) && !ASSIGNMENT.test(w.text)); return !!wrapped?.meta && !wrapped.text.includes("/"); }
    return !!head?.meta && (!head.text.includes("/") || /[$`]/.test(baseOf(head)));
  });
}

/** Every word of the command and of every string argument inside it, joined: what an assignment could be spelled in. */
function allWordsText(src: string, depth = 0): string {
  const parts: string[] = [];
  for (const words of tokenizeShell(src, true) ?? []) {
    for (const w of words) {
      parts.push(w.text);
      if (depth < 4 && /\s/.test(w.text)) parts.push(allWordsText(w.text, depth + 1));
    }
  }
  return parts.join(" ");
}

/** Every close the command makes, and how many commands mention one this reader cannot place. */
function collectCloses(
  src: string,
  env: NodeJS.ProcessEnv,
  depth: number,
  skipComments = false,
): { closes: CloseRead[]; unresolved: number; others: number; problem?: string } {
  const out = { closes: [] as CloseRead[], unresolved: 0, others: 0 };
  const commands = tokenizeShell(src);
  if (!commands) return { ...out, problem: "its quoting could not be read — run the close on its own" };
  const readDefs = definitionsAllowed(src, commands);
  const funcs = readDefs ? definedFunctions(commands) : new Map<string, ShellWord[]>();
  // Lines between a definition whose body opens on the next line and its closing brace: nothing runs until the call.
  let inBody = false;
  for (const raw of commands) {
    // Leading assignments and redirections are not the command.
    let words: ShellWord[] = [];
    let atHead = true;
    for (let i = 0; i < raw.length; i++) {
      const w = raw[i];
      if (!w.quoted && REDIRECT.test(w.text)) {
        if (w.meta) return { ...out, problem: "a redirection target is an expansion the guard cannot read — run the close on its own" };
        if (REDIRECT_NEEDS_TARGET.test(w.text)) i++;
        continue;
      }
      if (atHead && ASSIGNMENT.test(w.text)) {
        // `NAME="a b"` is one word and still an assignment; a substitution in its value is a command this reader cannot place.
        if (w.meta && (/\$\(.*\)/.test(w.text) || w.tick) && !onlyIdleAssignments(w.text)) out.unresolved++;
        continue;
      }
      atHead = false;
      words.push(w);
    }
    while (words.length > 1 && (TRANSPARENT.has(words[0].text) || SHELL_KEYWORDS.has(words[0].text)) && !words[1].text.startsWith("-")) words.shift();
    // `env [-i] [-u NAME] [-C dir] [NAME=value ...] command`, the same grammar
    // close-account.ts reads to pick the account (#3548): it is the command's
    // own prefix, not a wrapper that hides what runs.
    if (words[0]?.text === "env") {
      let i = 1;
      for (; i < words.length && (words[i].text.startsWith("-") || words[i].text.includes("=")); i++) {
        // `-S` / `--split-string` carries a whole command in one word.
        if (/^-[a-zA-Z]*S/.test(words[i].text) || words[i].text.startsWith("--split-string")) {
          return { ...out, problem: "env -S carries a whole command the guard cannot read — run the close on its own" };
        }
        if (["-C", "--chdir", "-P", "--path", "-u", "--unset"].includes(words[i].text)) i++;
      }
      words.splice(0, i);
    }
    if (!words.length) continue;
    // A function definition is read as the command its body begins with (#4728), so a body that names no issue
    // verb is no refusal. A body that closes is not a close: nothing runs until the call, so it is unresolved.
    // A body that is a shell or github-op is left as the definition's own words, refused as before.
    let defined = false;
    const def = readDefs ? functionDefinition(words) : null;
    if (inBody) {
      if (words.length === 1 && words[0].text === "}" && !words[0].quoted) { inBody = false; continue; }
      defined = true;
    }
    if (def) {
      let body = def.body;
      for (let d = functionDefinition(body); d; d = functionDefinition(body)) body = d.body;
      if (!body.length) { inBody = true; continue; }
      if (!SHELLS.has(baseOf(body[0])) && !body.some((_, i) => isOpScript(body, i))) { words = body; defined = true; }
    } else if (funcs.size && functionCalls(words, funcs).some(call => commandMentionsClose(call, true, 0))) {
      // A call of a function defined on this line: its body with its arguments spells a close this reader cannot place.
      out.unresolved++;
    }
    if (!words.length) continue;
    const base = words[0].text.split("/").pop() ?? "";
    // #4959: `gh issue comment "$(cat <literal path>)"` is read as the same comment with a typed number. A quoted
    // word is one argument, so what `cat` prints cannot change the subcommand. Nothing else of the line changes.
    if (skipComments && base === "gh" && words[1]?.text === "issue" && words[2]?.text === "comment" && words[3]?.quoted && CAT_ISSUE_NUMBER.test(words[3].text)) {
      words = [...words.slice(0, 3), { ...words[3], text: "0", meta: false, quoted: false }, ...words.slice(4)];
    }
    // A comment command's quoted body only mentions a close; the hook has
    // already checked its template. Every OTHER command of the line is still read.
    const opAt = words.findIndex((_, i) => isOpScript(words, i));
    if (skipComments && ((base === "gh" && words[1]?.text === "issue" && words[2]?.text === "comment") ||
      // Only github-op's own `comment` subcommand, the word right after the script:
      // `github-op.ts issue-update ... comment` is an update and is read.
      (opAt >= 0 && words[opAt + 1]?.text === "comment")) &&
      // A body the shell runs (`$(...)`, backticks) is not skipped, whatever it spells:
      // a close written with quotes (`g""h issue close`) is invisible to a literal test.
      !words.some(w => w.meta && (/\$\(|`/.test(w.text) || CLOSE_INVOCATION.test(w.text)))) continue;
    let read: CommandRead = { kind: "other" };
    if (base === "gh") {
      read = readGhClose(words, env);
    } else if (SHELLS.has(base)) {
      const c = words.findIndex((w, i) => i > 0 && /^-[a-zA-Z]*c[a-zA-Z]*$/.test(w.text));
      if (c > 0 && c + 1 < words.length) {
        if (depth >= 3) return { ...out, problem: "shells nested more than three deep — run the close on its own" };
        // A bare expansion (`bash -c "$CMD"`) is text the shell runs and this reader cannot see.
        if (words[c + 1].meta && !/\s/.test(words[c + 1].text)) out.unresolved++;
        const inner = collectCloses(words[c + 1].text, env, depth + 1);
        if (inner.problem) return { ...out, problem: inner.problem };
        out.closes.push(...inner.closes);
        out.unresolved += inner.unresolved;
        out.others += inner.others;
        continue;
      }
    } else {
      const op = words.findIndex((_, i) => isOpScript(words, i));
      if (op >= 0 && words[op + 1]?.text === "issue-update") read = readOpClose(words, op);
    }
    if (read.kind === "ambiguous") return { ...out, problem: read.reason };
    if (read.kind === "close") {
      if (defined) out.unresolved++; else out.closes.push(read);
      continue;
    }
    // `gh issue <verb other than close>`: a `close` in a path or a flag value is no verb (#4697), so the joined
    // text is not tested for one. A substitution or an expansion in its words is still read.
    const settled = base === "gh" && read.kind === "other" && read.settled === true;
    if (commandMentionsClose(words, true, 0, !settled)) out.unresolved++;
    else if (settled) out.others++;
  }
  return out;
}

/**
 * #4105: the one place the guard reads shell words rather than substrings.
 *
 * A PR title or body that merely talks about closing an issue made the
 * substring test refuse `gh pr create` and `gh issue comment`, commands that
 * close nothing. Only the quoted value of `--title`/`--body` (or `-t`/`-b`) of
 * those two invocations is blanked, and only when it is one complete quoted
 * string (a double-quoted one has no `$`, backtick or backslash in it; a single-quoted
 * one is literal to the shell). The scan of an invocation's
 * arguments stops at the first unquoted separator or expansion, so everything
 * after that point, and every other command, is read exactly as before.
 */
const PROSE_INVOCATION = /(?<=^|[;&|\n])(\s*)(gh\s+(?:pr\s+create|issue\s+comment)\b)((?:[^;&|\n"'`$\\()<>#]|"[^"$`\\]*"|'[^']*')*)/g;
const PROSE_FLAG_VALUE = /((?:^|\s)(?:--title|--body|-t|-b)(?:=|\s+))(?:"[^"$`\\]*"|'[^']*')/g;

/** True when `prefix` ends outside any quote, read the way the shell opens and closes them. */
function endsOutsideQuotes(prefix: string): boolean {
  let q = "";
  for (const c of prefix) {
    if (c === "\\" || c === "`") return false; // an escape or substitution: not read here
    if (q === "'") { if (c === q) q = ""; continue; }
    if (c === "$") return false; // $( nests quotes the flat scan cannot follow
    if (q) { if (c === q) q = ""; continue; }
    // A comment or a heredoc can hold a quote the shell never opens, or carry a later
    // executed command into a blanked span: not read here, so nothing after it is blanked.
    if (c === "#" || c === "<") return false;
    if (c === "'" || c === '"') q = c;
  }
  return q === "";
}

export function blankProseArguments(command: string): string {
  // Only an invocation at command position, outside any quote the shell opened
  // before it: a `gh pr create` inside a quoted string, a `$(...)` or a process
  // substitution is not one, and the span after it is code the shell runs.
  return command.replace(PROSE_INVOCATION, (whole, lead: string, head: string, args: string, offset: number) =>
    endsOutsideQuotes(command.slice(0, offset))
      ? lead + head + args.replace(PROSE_FLAG_VALUE, '$1""')
      : whole);
}

/** Variables that change which account, repository or program a later `gh` uses, so no assignment to one is idle. */
const EFFECTIVE_VARS = /^(?:GH_|GITHUB_|PATH$|HOME$|XDG_|BASH_ENV$|ENV$|LD_|DYLD_)/;

/**
 * #4662: every substitution in the command is the whole right-hand side of an
 * assignment that stands alone (`L=$(cat x)`, `L="$(cat x)"`), holds no close,
 * and assigns a variable that changes nothing gh reads. The close, if any, is
 * then another command of the line, and the word reader places its target:
 * a `$L` in it is refused there as not literal. A backtick, a `${`, an
 * unbalanced `$(`, a substitution in any other position, or one that holds a
 * close is not idle, and keeps the refusal.
 */
/** Commands that print or measure and run nothing they are given as text: the only heads an idle substitution may hold. */
const READ_COMMANDS = new Set(["cat", "head", "tail", "date", "ls", "echo", "printf", "wc", "pwd", "basename", "dirname", "grep", "sort",
  "uniq", "tr", "cut", "jq", "stat", "readlink", "whoami", "hostname", "id", "uname", "test", "["]);

/**
 * The detector cannot see what a subprocess runs (`printf 'gh iss%s close 5' ue | sh`,
 * a nested `$(...)`), so a substitution body is idle only when it is plain
 * commands from READ_COMMANDS: no nested substitution, no shell or runner in
 * the pipeline, no expansion in a command head (#4662).
 */
function onlyReadCommands(inner: string): boolean {
  inner = withoutRevisionSubstitutions(inner); // #5207
  if (/`|\$\(|\$\{/.test(inner)) return false;
  const commands = tokenizeShell(inner, false);
  if (!commands) return false;
  return commands.every(words => {
    const head = words.find(w => !ASSIGNMENT.test(w.text));
    return !!head && !head.meta && READ_COMMANDS.has(head.text);
  });
}

/**
 * #4906: heads that print, measure or move about and run nothing they are handed as text. READ_COMMANDS and a few more of the
 * same kind; `git` only with a read-only subcommand after it (GIT_READ), past any `-C <literal dir>`, `--no-pager` or `-P` (#4951). No shell, runner, `find`, `xargs`, `awk`
 * or `sed`: each can run a word it is given.
 */
/** `test -v 'a[$(cmd)]'`, `[ -v ... ]` and `printf -v` evaluate an operand as shell, so they are never idle (round 2). */
const EVALUATES_OPERANDS = new Set(["test", "[", "printf"]);
const IDLE_HEADS = new Set([...[...READ_COMMANDS].filter(c => !EVALUATES_OPERANDS.has(c)), "cd", "true", "false", ":", "sleep", "diff", "comm", "nl", "rev", "seq", "tac", "fold",
  "column", "md5sum", "sha1sum", "sha256sum", "du", "df", "file", "realpath"]);
const GIT_READ = new Set(["diff", "log", "show", "status", "patch-id", "rev-parse", "ls-files", "ls-remote", "ls-tree", "grep", "blame",
  "describe", "merge-base", "cat-file", "rev-list", "shortlog"]);
const RUNS_A_PROGRAM_OPTIONS = ["compress-program", "ext-diff", "textconv", "exec", "exec-path", "upload-pack", "receive-pack", "pager", "open-files-in-pager"];
/**
 * An option that names a program the command will run (`sort --compress-program=gh`, `git diff --ext-diff`). GNU and git
 * options may be cut to a prefix (`--compress-prog=`), so every prefix of those names counts, ambiguous ones too (refusing more is the safe side); for git the short
 * `-u` (ls-remote's upload-pack) and `-O` (grep's pager), alone or bundled (`-iO<cmd>`).
 */
function runsAProgram(w: ShellWord, git: boolean): boolean {
  const long = /^--([A-Za-z][\w-]*)(?:=|$)/.exec(w.text);
  if (long && RUNS_A_PROGRAM_OPTIONS.some(name => name.startsWith(long[1]))) return true;
  return git && /^-[a-zA-Z]*[uO]/.test(w.text);
}
const LOOP_KEYWORDS = new Set(["do", "then", "else", "elif", "if", "while", "until", "!", "{"]);

/**
 * #4993: the text with each `$( … )` replaced by `$x`, so the parentheses a substitution spells are not read as a subshell or a
 * grouping. A `$(` in single quotes is text. `null` when a `$(` is never closed.
 */
function withoutSubstitutions(text: string): string | null {
  let out = "";
  let quote = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote === "'") { out += ch; if (ch === "'") quote = ""; continue; }
    if (ch === "\\") { out += ch + (text[i + 1] ?? ""); i++; continue; }
    if (ch === "'" && quote === "") { quote = "'"; out += ch; continue; }
    if (ch === '"') { quote = quote === '"' ? "" : '"'; out += ch; continue; }
    if (ch !== "$" || text[i + 1] !== "(") { out += ch; continue; }
    const end = closingParen(text, i + 1);
    if (end < 0) return null;
    out += "$x";
    i = end;
  }
  return out;
}

/** The index of the `)` that closes the `(` at `open`, quote-aware (a paren in quotes or after a backslash is text); -1 when none. */
function closingParen(text: string, open: number): number {
  let depth = 0;
  let quote = "";
  for (let i = open; i < text.length; i++) {
    const ch = text[i];
    if (quote === "'") { if (ch === "'") quote = ""; continue; }
    if (ch === "\\") { i++; continue; }
    if (quote === '"') { if (ch === '"') quote = ""; continue; }
    if (ch === "'" || ch === '"') quote = ch;
    else if (ch === "(") depth++;
    else if (ch === ")" && --depth === 0) return i;
  }
  return -1;
}

/** #5207: `inner` with each innermost `$( )` that can only print a revision id (printsOnlyARevision) written as the word REV. */
function withoutRevisionSubstitutions(inner: string): string {
  // #5364: a body may hold a plain `$NAME` word (not a `$(`): printsOnlyARevision reads each such word.
  // A `||`, `;` or `|` ends the words headCommands is handed, so a substitution cut off there has no `)`: what it printed so far is read as the
  // revision print it is, and the commands after the separator are read on their own as commands of the line (a `gh` among them refuses there).
  const plain = (whole: string, body: string) => (printsOnlyARevision(body) ? "REV" : whole);
  return inner.replace(/\$\(((?:[^()`$]|\$(?!\())*)\)/g, (whole, body: string) => plain(whole, body))
    .replace(/\$\(((?:[^()`$]|\$(?!\())*)$/, (whole, body: string) => plain(whole, body));
}

/**
 * #5207, #5364: whether a `$( )` body can only print a revision id or a literal word: each command in it (a `||` fallback
 * included) is `git [-C <dir>] merge-base|rev-parse <refs>` or `echo <literal words>`. A ref may be a plain `$NAME` with a
 * suffix (`$H^2`), as a directory after `-C` may: neither runs a program, and neither may be spelled as an option.
 */
function printsOnlyARevision(body: string): boolean {
  const commands = tokenizeShell(body);
  if (!commands || commands.length === 0) return false;
  const plainVar = { test: (t: string) => { const m = /^\$(?:\{[A-Za-z_]\w*\}|[A-Za-z_]\w*)/.exec(t); return !!m && /^[\^~\w.:\/@-]*$/.test(t.slice(m[0].length)); } };
  // A literal ref: one starting with `-` is an option (`rev-parse --flags` prints options back); an expansion or backtick is unread unless it is a plain `$NAME` word.
  const ref = (w: ShellWord) => !w.quoted && (!w.meta || plainVar.test(w.text)) && !/^-|`/.test(w.text) && (!/\$/.test(w.text) || plainVar.test(w.text)) && !/\$\(|\$\{[^}]*[^\w}]/.test(w.text);
  return commands.some(words => words[0]?.text === "git") && commands.every(words => {
    const [head, ...rest] = words;
    if (!head || head.quoted || head.meta) return false;
    if (head.text === "echo") return rest.length > 0 && rest.every(w => !w.meta && !/^-|[$`<>]/.test(w.text));
    if (head.text !== "git") return false;
    let s = 0;
    while (rest[s] && !rest[s].quoted && rest[s].text === "-C" && rest[s + 1] && ref(rest[s + 1])) s += 2;
    const [sub, ...args] = rest.slice(s);
    return !!sub && !sub.quoted && !sub.meta && (sub.text === "merge-base" || sub.text === "rev-parse") && args.length > 0 && args.every(ref);
  });
}

/**
 * #4906: a line whose every command is a plain read or move (IDLE_HEADS), at any depth of `$( )`, runs no `gh`: a command
 * word that is not one of those, quoted, or an expansion, refuses it. The arguments of such a command are data, whatever
 * quotes or expansions they hold. The line stays `ambiguous` for what it cannot read: a backtick, a heredoc, a process
 * substitution in double quotes, an unbalanced `$(` or `<(`, a head that could be `gh`. A `<( )` or `>( )` body is read as a
 * `$( )` body is, so one that holds a pipe of plain reads is no refusal (#5144).
 */
function idleReadLine(command: string, depth = 0): boolean {
  // `$'\x63lose'` spells a word the tokenizer does not unescape: not read.
  if (depth > 8 || /`|<<|\$['"]/.test(command)) return false;
  let flat = "";
  let quote = "";
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    // A `$(` inside single quotes is text: reading it as a substitution would swallow the commands between two quoted strings.
    if (quote === "'") { flat += ch; if (ch === "'") quote = ""; continue; }
    if (ch === "\\") { flat += ch + (command[i + 1] ?? ""); i++; continue; }
    if (ch === "'" && quote === "") { quote = "'"; flat += ch; continue; }
    if (ch === '"') { quote = quote === '"' ? "" : '"'; flat += ch; continue; }
    // #5144: an unquoted `<(` or `>(` hands its body to another process, a command line read as `$( )`'s is, pipes and all.
    // Inside double quotes it is text, so it is read only there where it cannot be one: refused as before.
    const procSub = (ch === "<" || ch === ">") && command[i + 1] === "(";
    if (procSub && quote === '"') return false;
    if (!procSub && (ch !== "$" || command[i + 1] !== "(")) { flat += ch; continue; }
    const open = i + 1;
    const end = closingParen(command, open);
    if (end < 0 || !idleReadLine(command.slice(open + 1, end), depth + 1)) return false;
    // #5207: a substitution that can only print a revision id is a plain word, not an expansion that might spell an option naming a program.
    flat += !procSub && printsOnlyARevision(command.slice(open + 1, end)) ? "REV" : "$x";
    i = end;
  }
  // A function or alias defined on the line may shadow an idle head, so a body can run gh through it (round 2).
  if (/\(\s*\)|(?:^|[\s;&|{(])(?:function|alias)\s/.test(flat)) return false;
  const commands = tokenizeShell(flat);
  // What is left of a `$(` or backtick is text a command may still evaluate (`test -v 'a[$(cmd)]'`, `printf -v`): not read.
  if (!commands || commands.some(words => words.some(w => /\$\(|`/.test(w.text)))) return false;
  return commands.every(words => {
    let k = 0;
    // Loop and test keywords and assignments, in either order (`do f=x`, `FOO=1 if`), come before the command word.
    while (k < words.length && (ASSIGNMENT.test(words[k].text) || (!words[k].quoted && LOOP_KEYWORDS.has(words[k].text)))) {
      const name = ASSIGNMENT.test(words[k].text) ? words[k].text.split("=")[0] : "";
      if (EFFECTIVE_VARS.test(name) || /^(?:GIT_|PAGER$|MANPAGER$|EDITOR$|VISUAL$|LESS)/.test(name)) return false;
      k++;
    }
    if (k >= words.length) return true;
    const head = words[k];
    if (head.quoted || head.meta) return false;
    if (head.text === "for") return true;
    if (head.text === "done" || head.text === "fi" || head.text === "}") return words.length === k + 1;
    if (!IDLE_HEADS.has(head.text) && head.text !== "git") return false;
    const rest = words.slice(k + 1);
    // sort and git take an option that names a program: an argument made by expansion may be that option (round 2).
    if ((head.text === "sort" || head.text === "git") && rest.slice(0, rest.findIndex(w => w.text === "--") < 0 ? rest.length : rest.findIndex(w => w.text === "--")).some(w => w.text.includes("$") && (w.text.startsWith("-") || w.text.startsWith("$")))) return false;
    if (rest.some(w => runsAProgram(w, head.text === "git"))) return false;
    if (head.text !== "git") return true;
    // #4951: `-C <dir>` pairs, `--no-pager` and `-P` may come before the subcommand, as `cd <dir>` does. The dir must be a literal word.
    let s = 0;
    while (s < rest.length) {
      const o = rest[s];
      if (!o.quoted && !o.meta && (o.text === "--no-pager" || o.text === "-P")) s++;
      else if (!o.quoted && !o.meta && o.text === "-C" && rest[s + 1] && !rest[s + 1].meta) s += 2;
      else break;
    }
    const sub = rest[s];
    return !!sub && !sub.quoted && !sub.meta && GIT_READ.has(sub.text);
  });
}

/**
 * #4906: a shell run on `$A`, where `A` was given one literal path earlier in the line (`A=~/x/run.sh; bash $A f`), is run on
 * that path. The path is written into the line, so the reading that already handles `bash ~/x/run.sh f` applies. A name
 * assigned twice, assigned anything but a plain path, or one gh reads (EFFECTIVE_VARS) is left as typed.
 */
function resolveScriptVars(command: string): string {
  let out = command;
  for (const m of command.matchAll(/(?:^|[;&\n])[ \t]*([A-Za-z_][A-Za-z0-9_]*)=("?)([~\/\w.@%+:,=-]+)\2[ \t]*(?=$|[;&\n])/g)) {
    const [, name, quote, path] = m;
    if (EFFECTIVE_VARS.test(name)) continue;
    const start = out.indexOf(m[0]);
    if (start < 0 || (quote && path.startsWith("~"))) continue;
    const at = start + m[0].length;
    const use = new RegExp(`((?:^|[;&|\\n(]|\\b(?:then|do|else))[ \\t]*(?:[A-Za-z_]\\w*=[^\\s;&|]*[ \\t]+)*(?:\\S*/)?(?:${[...SHELLS].join("|")})[ \\t]+)(?:"\\$${name}"|\\$${name})(?![\\w{])`, "g");
    const next = out.replace(use, (whole, head: string, offset: number) => offset >= at ? `${head}${path}` : whole);
    // The name is then spelled once in the line, at its assignment: any other spelling (`for A in -c`, `mapfile A`, `A+=`,
    // `${A:=x}`, `read A`, a second `A=`) could change what it holds before the shell runs it, so the line is left as typed.
    if (next !== out && (next.match(new RegExp(`\\b${name}\\b`, "g")) ?? []).length === 1) out = next;
  }
  return resolveHeadVars(out);
}

/**
 * #5313: a command head spelled `$C` or `"$C"`, where `C` was given one literal path earlier in the line (`C="/opt/app/bin/tool"; "$C" --size 3`),
 * is that path. The path may hold spaces when it is quoted. A program that runs text it is handed, a wrapper, an interpreter or gh is left as
 * typed, as is a name assigned twice or spelled any other way, so only a head that names an ordinary program is rewritten into the line.
 */
function resolveHeadVars(command: string): string {
  let out = command;
  for (const m of command.matchAll(/(?:^|[;&\n])[ \t]{0,16}([A-Za-z_][A-Za-z0-9_]*)=(?:"([~\/\w.@%+:,= -]+)"|([~\/\w.@%+:,=-]+))[ \t]*(?=$|[;&\n])/g)) {
    const [, name, quotedPath, barePath] = m;
    const path = quotedPath ?? barePath;
    if (EFFECTIVE_VARS.test(name) || (quotedPath !== undefined && path.startsWith("~"))) continue;
    const base = path.split("/").pop() ?? "";
    if (base === "" || base === "gh" || TEXT_RUNNERS.has(base) || WRAPPERS.has(base) || path.trim() !== path) continue;
    const start = out.indexOf(m[0]);
    if (start < 0) continue;
    const at = start + m[0].length;
    const use = new RegExp(`((?:^|[;&|\\n(]|\\b(?:then|do|else))[ \\t]*)(?:"\\$${name}"|\\$${name})(?![\\w{])`, "g");
    const how = nameFixedOnce(command, name, path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), true);
    if (!how) continue;
    // An assignment joined by `&&` runs only when the commands before it succeed: a use is read only inside that same `&&` chain.
    const next = out.replace(use, (whole, head: string, offset: number) => offset >= at && (how === "plain" || !/[;\n|]|(?<!&)&(?!&)/.test(out.slice(at, offset + head.length))) ? `${head}${/\s/.test(path) ? `"${path}"` : path}` : whole);
    if (next !== out) out = next;
  }
  return out;
}

/**
 * #4933: `$(( … ))` is arithmetic, not a command substitution. Each balanced one is rewritten to what can still run
 * inside it: its inner text when that holds a `$(` (a `$( )` inside arithmetic still runs), else `0`. `$((cmd); cmd2)`,
 * a subshell inside a substitution, has no adjacent `))` closing and is left as typed.
 */
function withoutArithmetic(command: string): string {
  for (let guard = 0; guard < 50; guard++) {
    // A `$((` inside single quotes is text, not arithmetic: it opens nothing (#4933 review round 2).
    let at = -1;
    let sq = false;
    for (let i = 0; i < command.length; i++) {
      const ch = command[i];
      if (sq) { if (ch === "'") sq = false; continue; }
      if (ch === "\\") { i++; continue; }
      if (ch === "'") sq = true;
      else if (ch === "$" && command.startsWith("$((", i)) { at = i; break; }
    }
    if (at < 0) return command;
    // Open parens by index: the `$(` at `at + 1` and the arithmetic's own `(` at `at + 2` must close on adjacent `))`.
    const open: number[] = [];
    let end = -1;
    let inner2 = -1;
    let quote = "";
    for (let i = at + 1; i < command.length; i++) {
      const ch = command[i];
      if (quote === "'") { if (ch === "'") quote = ""; continue; }
      if (ch === "\\") { i++; continue; }
      if (quote === '"') { if (ch === '"') quote = ""; continue; }
      if (ch === "'" || ch === '"') quote = ch;
      else if (ch === "(") open.push(i);
      else if (ch === ")") {
        const from = open.pop();
        if (from === at + 2) inner2 = i;
        if (open.length === 0) { end = i; break; }
      }
    }
    // Not closed by two adjacent parens (`$((a); b)`, `$((a) + (b))`: a subshell in a substitution): read as before.
    if (end < 0 || inner2 !== end - 1) return command;
    const inner = command.slice(at + 3, end - 1);
    command = command.slice(0, at) + (inner.includes("$(") ? inner.trim() : "0") + command.slice(end + 1);
  }
  return command;
}

/**
 * #5062: the line with the inside of each single-quoted span blanked, for the checks that look for a backtick,
 * `${` or `$(` the shell would run. Inside single quotes they are text. A line this walk cannot read the way
 * the shell does (an unbalanced quote, a heredoc, a comment, `$'...'`) comes back unchanged, so it reads as before.
 */
function withoutSingleQuoted(command: string): string {
  const words = tokenizeShell(command, true);
  if (!words || mayRunQuotedText(words)) return command;
  let out = "";
  let quote = "";
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote === "'") {
      if (ch === "'") { quote = ""; out += ch; } else out += ch === "\n" ? ch : " ";
      continue;
    }
    if (ch === "\\") { out += ch + (command[i + 1] ?? ""); i++; continue; }
    if (quote === '"') { if (ch === '"') quote = ""; out += ch; continue; }
    if (ch === "<" && command[i + 1] === "<") return command;
    if (ch === "#" && (i === 0 || /[\s;&|(]/.test(command[i - 1]))) return command;
    if (ch === "$" && command[i + 1] === "'") return command;
    if (ch === "'" || ch === '"') quote = ch;
    out += ch;
  }
  return quote === "" ? out : command;
}

/** `text` with each balanced `$( )` replaced by `$x`, so a `;` or `|` inside one splits nothing. */
function maskSubstitutions(text: string): string {
  let out = "";
  let from = 0;
  for (;;) {
    const at = text.indexOf("$(", from);
    const end = at < 0 ? -1 : closingParen(text, at + 1);
    if (end < 0) return out + text.slice(from);
    out += text.slice(from, at) + "$x";
    from = end + 1;
  }
}

/**
 * #5075: the name a `$(` at the end of `lead` assigns, when the substitution is the value of an assignment
 * word and nothing else runs with it; undefined otherwise. Read as words, as `idleReadLine` reads them, so each
 * way a line leads into an assignment (a keyword, a group opener, a case arm, an earlier quoted or second
 * assignment) is read once. `lead` is the text before the `$(`, `tail` the text after its `)`.
 * The lead's last simple command is leading `SHELL_KEYWORDS` and bare `(`, then assignments, the last `NAME=`
 * or `NAME="`; the tail's, up to the end of that command, is assignments or a bare `)`.
 */
function idleAssignmentName(lead: string, tail: string): string | undefined {
  // A `"` last in the lead opens the value: take it off, then the `h=` before it must be an unquoted word.
  const valueQuoted = lead.endsWith('"');
  const stripped = maskSubstitutions(valueQuoted ? lead.slice(0, -1) : lead);
  if (!stripped.endsWith("=")) return undefined;
  const words = (tokenizeShell(stripped, true) ?? []).at(-1);
  if (!words) return undefined;
  let k = 0;
  while (k < words.length && !words[k].quoted && (SHELL_KEYWORDS.has(words[k].text) || words[k].text === "(")) k++;
  const assigns = words.slice(k);
  const last = assigns.at(-1);
  const name = last && !last.quoted ? last.text.match(/^([A-Za-z_][A-Za-z0-9_]*)=$/)?.[1] : undefined;
  if (!name || !assigns.every(w => ASSIGNMENT.test(w.text) && !EFFECTIVE_VARS.test(w.text.split("=")[0]))) return undefined;
  // The closing quote, if any, ends the value, and the word ends with it.
  const rest = tail.match(valueQuoted ? /^"(?=[\s;|&)]|$)/ : /^(?=[\s;|&)]|$)/);
  if (!rest) return undefined;
  const next = (tokenizeShell("X " + maskSubstitutions(tail.slice(rest[0].length)), true) ?? [])[0]?.slice(1) ?? [];
  const tailOk = next.every(w => !w.quoted && w.text === ")" || ASSIGNMENT.test(w.text) && !EFFECTIVE_VARS.test(w.text.split("=")[0]));
  return tailOk ? name : undefined;
}

/**
 * #5313: a backtick, or a `${` that is not a plain `${name}`. A plain braced name (`${tag}`, `${1}`) expands exactly as `$tag` does, and `$name` was never
 * refused here, so it is no reason to refuse; `${x:-text}`, `${!x}`, `${x#p}` and every other operator form stay refused.
 */
const BACKTICK_OR_OPERATOR_BRACE = /`|\$\{(?!(?:[A-Za-z_]\w*|\d+)\})/;

function onlyIdleAssignments(command: string): boolean {
  if (BACKTICK_OR_OPERATOR_BRACE.test(withoutSingleQuoted(command))) return false;
  command = withoutArithmetic(command);
  let from = 0;
  for (;;) {
    const at = command.indexOf("$(", from);
    // An assignment is idle only if no command of the line has an expansion
    // as its head: `L=$(printf 'gh issue close 5'); $L` runs what it printed.
    // Nor may any command of the line be a runner or a shell: `echo "$L" | sh`
    // runs what the substitution printed, with or without arguments.
    // #5075: a leading shell keyword, or a brace before an assignment, is no command head: the command after it is read, so `then $h` and `{ $h; }` still refuse.
    if (at < 0) return !(tokenizeShell(command, true) ?? []).map(words => { let g = 0; while (g < words.length - 1 && !words[g].quoted && SHELL_KEYWORDS.has(words[g].text) && (words[g].text !== "{" || ASSIGNMENT.test(words[g + 1].text))) g++; return words.slice(g); }).some(words => headCommands(words)[0]?.[0]?.meta || headCommands(words).some(c => runsItsArguments(c, command)));
    // Quote-aware: a paren in quotes or after a backslash is text, so it
    // neither ends the body early nor keeps it open.
    const end = closingParen(command, at + 1);
    if (end < 0) return false;
    const name = idleAssignmentName(command.slice(0, at), command.slice(end + 1));
    if (!name || EFFECTIVE_VARS.test(name)) return false;
    const inner = command.slice(at + 2, end);
    if (CLOSE_INVOCATION.test(inner) || wordsMentionClose(inner, 0) || /\beval\b/.test(inner)) return false;
    if (!onlyReadCommands(inner)) return false;
    from = end + 1;
  }
}

/**
 * #4593: the whole command is one `cat <<'TAG'` (or `<<"TAG"`) heredoc and its body,
 * terminated by the first line that is exactly TAG, with nothing after it but
 * whitespace. A quoted tag makes the body literal (no expansion), `cat` runs
 * nothing it prints, and with no redirect, pipe, argument or later command there
 * is no file or process to carry the text to a shell: the body is data.
 * `cat > f <<'T'` is not this (a script written now is run by a later call),
 * nor `<<-`, an unquoted tag, or any text after the terminator: they read as before.
 */
const INERT_CAT_HEREDOC_HEAD = /^\s*cat <<(['"])([A-Za-z_][A-Za-z0-9_]*)\1[ \t]*$/;
function isInertCatHeredoc(command: string): boolean {
  const lines = command.split("\n");
  const head = INERT_CAT_HEREDOC_HEAD.exec(lines[0]);
  if (!head) return false;
  const end = lines.findIndex((line, i) => i > 0 && line === head[2]);
  return end > 0 && lines.slice(end + 1).every(line => /^[ \t]*$/.test(line));
}

/**
 * #4780: a quoted heredoc handed to a data sink or an interpreter is not a
 * shell the tokenizer should read (`$(` in it is text, and it is another
 * language's program). Its body is dropped from the reading only when the line's
 * consumer is on an allowlist (`cat`, `tee`, `git commit -F -`, `gh issue
 * comment`, `python3 -`...) and every stage it is piped into is too; any other
 * consumer (`bash`, `ssh`, an expansion head, a program not named) may run it
 * as shell, so its body is read as before, and an unquoted tag is never dropped.
 *
 * A body kept out of the shell reading is still read flat (quotes, `+`, commas
 * and brackets taken out): a body that spells `gh issue close` that way
 * (`["gh","issue","close"]`, `"gh iss"+"ue close"`) is not dropped, and the line
 * reads ambiguous when nothing else of it closes, since a close in another
 * language cannot be placed. IssueCloseGuard catches accidents (P-072): a close
 * built at run time from pieces no text holds (`chr()`, a reversed string) is
 * not read.
 */
const HEREDOC_SINKS = new Set(["cat", "tee", "head", "tail", "wc", "sort", "uniq", "tr", "cut", "grep", "egrep", "fgrep", "jq", "base64",
  "diff", "patch", "tac", "rev", "nl", "fold", "fmt", "pbcopy"]);
const HEREDOC_INTERPRETERS = /^(?:python[0-9.]*|node(?:js)?|bun|deno|perl|ruby|php|lua|Rscript)$/;

/** Whether one stage (a simple command's text) reads its stdin only as data or as another language's program. */
function dataConsumerStage(stage: string): boolean {
  if (/`|\$\(|[<>]\(/.test(stage)) return false;
  const words = (tokenizeShell(stage, true) ?? []).flat();
  let i = 0;
  while (i < words.length) {
    // Words that only front a command: `do`, `then`, `{`, `env A=1`, `sudo`...
    if (!words[i].quoted && (ASSIGNMENT.test(words[i].text) || /^(?:do|then|else|elif|\{|!|env|sudo|exec|command|time|nohup)$/.test(words[i].text))) i++;
    else if (!words[i].quoted && REDIRECT.test(words[i].text)) i += REDIRECT_NEEDS_TARGET.test(words[i].text) ? 2 : 1;
    else break;
  }
  const head = words[i];
  if (!head || head.meta) return false;
  const name = baseOf(head);
  if (HEREDOC_SINKS.has(name) || HEREDOC_INTERPRETERS.test(name)) return true;
  const arg = (from: number, skipOpts: RegExp) => {
    let j = from;
    while (j < words.length && words[j].text.startsWith("-")) j += skipOpts.test(words[j].text) ? 2 : 1;
    return j < words.length ? j : -1;
  };
  if (name === "git") return ["commit", "tag", "apply", "am", "notes"].includes(words[arg(i + 1, /^(?:-[Cc]|--git-dir|--work-tree)$/)]?.text ?? "");
  if (name === "gh") {
    const n = arg(i + 1, /^(?:-R|--repo)$/);
    const v = n < 0 ? -1 : arg(n + 1, /^(?:-R|--repo)$/);
    const noun = words[n]?.text;
    const verb = words[v]?.text ?? "";
    return (noun === "issue" && ["comment", "create", "edit"].includes(verb)) || (noun === "pr" && ["create", "comment", "edit", "review"].includes(verb));
  }
  return false;
}

interface HeredocOp { start: number; end: number; word: string; quoted: boolean; dash: boolean; stage: number }

/** The heredoc operators of one line, read outside quotes and comments; null when one cannot be read. */
function heredocOps(line: string): HeredocOp[] | null {
  const ops: HeredocOp[] = [];
  let q = "";
  let stage = 0;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q === "'") { if (c === q) q = ""; continue; }
    if (c === "\\") { i++; continue; }
    if (q === '"') { if (c === q) q = ""; continue; }
    if (c === "'" || c === '"') { q = c; continue; }
    if (c === "#" && (i === 0 || /[\s;&|(]/.test(line[i - 1]))) break;
    // `$((1<<3))` is arithmetic, whose `<<` is no heredoc.
    if (c === "(" && line[i - 1] === "$" && line[i + 1] === "(") {
      const close = line.indexOf("))", i + 2);
      if (close < 0) return null;
      i = close + 1;
      continue;
    }
    // `2>&1`, `>&2` and `&>f` are redirections, not the end of a stage.
    if (c === "&" && (/[<>]/.test(line[i - 1] ?? "") || /[<>]/.test(line[i + 1] ?? ""))) continue;
    if (c === ";" || c === "|" || c === "&" || c === "(" || c === "`") { stage = i + 1; continue; }
    if (c !== "<" || line[i + 1] !== "<" || line[i - 1] === "<") continue;
    if (line[i + 2] === "<") { i += 2; continue; }
    let j = i + 2;
    const dash = line[j] === "-";
    if (dash) j++;
    while (line[j] === " " || line[j] === "\t") j++;
    let word: string;
    let quoted = true;
    const open = line[j];
    if (open === "'" || open === '"') {
      const close = line.indexOf(open, j + 1);
      if (close < 0) return null;
      word = line.slice(j + 1, close);
      j = close + 1;
    } else {
      const m = /^\\?([A-Za-z0-9_.-]+)/.exec(line.slice(j));
      if (!m) return null;
      quoted = line[j] === "\\";
      word = m[1];
      j += m[0].length;
    }
    // A tag with a quote or a backslash in it, or a quote right after it, is not read.
    // Only whitespace or an operator may follow the tag: `<<'EOF'x` ends its body at `EOFx`, not `EOF`.
    if (!word || /["'\\\s]/.test(word) || !/[\s;|&<>)]/.test(line[j] ?? " ")) return null;
    // A line continued with a backslash joins the next line to this one: not read.
    if (line.endsWith("\\")) return null;
    ops.push({ start: i, end: j, word, quoted, dash, stage });
    i = j - 1;
  }
  return ops;
}

/** Does the body, read flat as another language's text, spell a close once quotes, `+`, commas and brackets are gone? */
function bodySpellsClose(body: string): boolean {
  const decoded = decodeShellEscapes(body);
  return flatBodySpellsClose(body) || (decoded !== body && flatBodySpellsClose(decoded));
}

function flatBodySpellsClose(body: string): boolean {
  const flat = body.replace(/["'`\\+]/g, "").replace(/[^\w./:=-]+/g, " ");
  // `gh`, then `issue`, then `close`, each found after the last: a linear walk, where GH_CLOSE's lazy gaps
  // rescan a whole one-line body from every `gh` (a 20 KB runbook took 3.5 s).
  const gh = /\bgh\b/i.exec(flat);
  if (gh) {
    const issue = /\bissue\b/gi;
    issue.lastIndex = gh.index + 2;
    const at = issue.exec(flat);
    if (at) {
      const close = /\bclose\b/gi;
      close.lastIndex = at.index + 5;
      if (close.test(flat)) return true;
    }
  }
  if (OP_CLOSE.test(flat)) return true;
  // Squashed, `ghissueclose` must start at a `gh` word, never inside prose ("the high issue closed").
  for (const m of body.matchAll(/\bgh\b/g)) {
    if (/^ghissueclose/i.test(body.slice(m.index, m.index + 120).replace(/[^A-Za-z0-9]/g, ""))) return true;
  }
  return /githubopts?issueupdate.*stateclosed/i.test(body.replace(/[^A-Za-z0-9]/g, ""));
}

/** Does the text hold a `$(`, a backtick or a process substitution still open at its end (`eval $(cat <<'EOF'`)? */
function openSubstitution(prefix: string): boolean {
  let p = prefix.replace(/`[^`]*`/g, "").replace(/\$\(\([^()]*\)\)/g, "");
  for (let before = ""; before !== p;) { before = p; p = p.replace(/[$<>]\([^()]*\)/g, ""); }
  return /`|[$<>]\(/.test(p);
}

/** A shell's escapes in a written body, decoded as the file's reader will: a backslash-newline pair joins, `\xNN`, `\NNN`, `\uNNNN` and `\UNNNNNNNN` are the character they name (#4876). */
function decodeShellEscapes(body: string): string {
  const chr = (code: number) => (code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "");
  return body
    .replace(/\\\r?\n/g, "")
    .replace(/\\x([0-9a-fA-F]{1,2})/g, (_m, h: string) => chr(parseInt(h, 16)))
    .replace(/\\u([0-9a-fA-F]{4})/g, (_m, h: string) => chr(parseInt(h, 16)))
    .replace(/\\U([0-9a-fA-F]{8})/g, (_m, h: string) => chr(parseInt(h, 16)))
    .replace(/\\0?([0-7]{1,3})/g, (_m, o: string) => chr(parseInt(o, 8)));
}

/** A `date` substitution whose output is digits, day and month names, `+`, `-`, `:`, `/`, `.`, `_` and a literal `T` or `Z`: no word, no newline, no text of the command's own. */
const DATE_SUBSTITUTION = "\\$\\(date(?: -u)?(?: \\+(?:%[YmdHMSsjyUWuwaAbBpIlkez]|[-:/._TZ])+)?\\)";

/** Prose and notes: no glob, pipe, brace, bracket, redirect, `%`, `!`, `~`, `;`, `&`, backslash or `$`, so a later `bash f` finds no word the shell would expand into another command (`g[h]`, a star-and-question glob path, `printf 'clos%s'`, `| rev`). */
const PLAIN_BODY = /^[^*?\[\]{}|&;<>%!~\\$`]*$/;

/** A name the shell or the loader reads before it runs `date`: set in the same statement list, it can swap the program a `$(date)` runs. */
const EXPORTED_NAME = /^(?:PATH|IFS|ENV|BASH_ENV|SHELLOPTS|BASHOPTS|PS4|PROMPT_COMMAND|CDPATH|GLOBIGNORE|TZDIR|HOME|LD_\w*|LC_\w*|LANG\w*|BASH_FUNC_\w*)$/;

/**
 * #4876: the text an unquoted heredoc writes, or null when it could be a command the file's reader runs.
 * An unquoted tag expands its body, so the body is data only when every expansion in it is one this function can name:
 * (1) no backtick (a backslash is read by `decodeShellEscapes` and the substitution below); (2) a `$` only before a `date` substitution of the shape above,
 * a variable name, or whitespace; (3) a variable only when it is a plain word or a date substitution assigned by a statement
 * of its own BEFORE the sink, with every statement before the sink such an assignment (nothing else can set a name or define `date`);
 * (4) the sink's own stage carries no assignment. The returned text has each expansion replaced by its value,
 * and `dropDataHeredocBodies` reads it for a spelled close as it reads the raw body.
 */
function unquotedBodyText(body: string, prefix: string, stage: string): string | null {
  if (body.includes("`")) return null;
  if (/(?:^|[\s/=])(?:python[0-9.]*|node(?:js)?|bun|deno|perl|ruby|php|lua|Rscript)(?:\s|$)/.test(stage)) return null;
  const date = new RegExp(DATE_SUBSTITUTION, "g");
  let text = body.replace(date, "0");
  if (/\$(?![A-Za-z_]|\s|$)/m.test(text)) return null;
  if (text === body && !/\$[A-Za-z_]/.test(text)) return PLAIN_BODY.test(text) ? text : null;
  if (/^\s*[A-Za-z_]\w*\+?=/.test(stage)) return null;
  const values = new Map<string, string>();
  for (const statement of prefix.split(/[;\n]/)) {
    const s = statement.trim();
    if (!s) continue;
    const m = /^([A-Za-z_]\w*)=(.*)$/.exec(s);
    if (!m || EXPORTED_NAME.test(m[1])) return null;
    if (new RegExp(`^${DATE_SUBSTITUTION}$`).test(m[2])) values.set(m[1], "0");
    else if (/^[\w./:@%+,~-]*$/.test(m[2])) values.set(m[1], m[2]);
    else return null;
  }
  let unset = false;
  text = text.replace(/\$([A-Za-z_]\w*)/g, (_m, name: string) => {
    const v = values.get(name);
    if (v === undefined) { unset = true; return ""; }
    return v;
  });
  return unset || !PLAIN_BODY.test(text) ? null : text;
}

/**
 * #4933: `cat > notes.md <<'EOF'` writes prose to a data file. Its body is dropped even when it spells a close inside
 * a sentence (a ruling quoting a guard finding's line), when (1) the quoted heredoc is the whole stage and nothing is
 * piped on, (2) the file has a data extension, (3) no other word of the command names that file except as the value of
 * `--body-file` (a `bash notes.md`, `. notes.md`, `make --file notes.md` or `$(cat notes.md)` reads it as before; so does
 * a glob that matches it, a `$` beside a path, `find` and `xargs`), and (4) no body
 * line BEGINS with a close, once its quotes and escapes are gone: a line that is one stays read, as it is on main.
 */
function writesOnlyDataFile(stage: string, rest: string, body: string, others: string): boolean {
  const m = /^\s*cat\s+>>?\s*(['"]?)([\w.\/~+@%-]+\.(?:md|txt|json|ya?ml|log|out|body|csv|html))\1\s*$/.exec(stage);
  if (!m || !/^\s*(?:$|[;&])/.test(rest)) return false;
  const startsWithClose = (line: string) => /^\s*(?:[A-Za-z_]\w*=\S*\s+)*(?:\S*\/)?gh\b.*\bissue\b.*\bclose\b/i.test(decodeShellEscapes(line).replace(/["'$\\]/g, ""));
  if (body.split("\n").some(startsWithClose)) return false;
  const name = m[2].split("/").pop() ?? m[2];
  // A word that could spell the file without naming it (a glob that matches it, a `$` beside a path, `find`, `xargs`)
  // is a reader this function cannot see: the body stays read.
  for (const word of others.split(/[\s;&|()<>]+/)) {
    const bare = word.replace(/['"]/g, "");
    if (/^(?:find|xargs)$/.test(bare) || (/\$/.test(bare) && /[./]/.test(bare))) return false;
    // A word the shell rewrites before it names a path (brace expansion, two variables joined) is a reader this
    // function cannot see (#4933 review round 2).
    if (/\{[^{}]*(?:,|\.\.)[^{}]*\}/.test(bare) || (bare.match(/\$/g) ?? []).length > 1) return false;
    if (/[*?[]/.test(bare)) {
      const last = bare.split("/").pop() ?? bare;
      if (/\[/.test(last) || last.split("*").length > 4) return false;
      const glob = last.replace(/[.+^${}()|\\\]]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
      if (new RegExp(`^${glob}$`).test(name)) return false;
    }
  }
  // The shell drops quotes and backslashes before a word names a path: `r.m""d` and `no\tes.md` are the file. Look
  // for the name in that spelling too, and treat a mention that is not a `--body-file` value as a reader.
  const seen = (text: string) => {
    let from = 0;
    for (;;) {
      const at = text.indexOf(name, from);
      if (at < 0) return true;
      from = at + name.length;
      let i = at;
      while (i > 0 && /[\w.\/~+@%-]/.test(text[i - 1])) i--;
      if (i > 0 && /['"]/.test(text[i - 1])) i--;
      if (!/--body-file(?:[ \t]+|=)$/.test(text.slice(Math.max(0, i - 16), i))) return false;
    }
  };
  return seen(others) && seen(others.replace(/['"\\]/g, ""));
}

function dropDataHeredocBodies(command: string): { command: string; spelled: boolean } {
  const same = { command, spelled: false };
  if (!command.includes("<<")) return same;
  const lines = command.split("\n");
  const out: string[] = [];
  let spelled = false;
  let dropped = false;
  for (let n = 0; n < lines.length;) {
    let line = lines[n];
    const ops = line.includes("<<") ? heredocOps(line) : [];
    if (!ops) return same;
    if (!ops.length) { out.push(line); n++; continue; }
    let next = n + 1;
    const kept: string[] = [];
    const cuts: HeredocOp[] = [];
    for (const op of ops) {
      const end = lines.findIndex((l, k) => k >= next && (op.dash ? l.replace(/^\t+/, "") : l) === op.word);
      if (end < 0) return same;
      const rest = line.slice(op.end);
      const piped = rest.split(/(?<!\|)\|(?!\|)/).slice(1).map(s => s.split(/[;&]|\|\|/)[0]);
      const body = lines.slice(next, end).join("\n");
      const stageText = line.slice(op.stage, op.start);
      const written = op.quoted ? body : unquotedBodyText(body, lines.slice(0, n).concat(line.slice(0, op.stage)).join("\n"), [stageText, ...piped].join(" | "));
      const shape = !/`|\$\(|[<>]\(/.test(rest) && !openSubstitution(line.slice(0, op.start)) && dataConsumerStage(stageText) && piped.every(dataConsumerStage);
      const consumer = shape && written !== null;
      const dataFile = consumer && op.quoted && writesOnlyDataFile(stageText, rest, body, [line.slice(0, op.stage), rest, ...lines.slice(0, n), ...lines.slice(end + 1)].join("\n"));
      if (consumer && (dataFile || (!bodySpellsClose(body) && !bodySpellsClose(written)))) cuts.push(op);
      else {
        if (shape && (written === null ? bodySpellsClose(body) : true)) spelled = true;
        kept.push(...lines.slice(next, end + 1));
      }
      next = end + 1;
    }
    for (const op of cuts.reverse()) { line = line.slice(0, op.start) + line.slice(op.end); dropped = true; }
    out.push(line, ...kept);
    n = next;
  }
  return dropped || spelled ? { command: out.join("\n"), spelled } : same;
}

export function parseCloseTarget(command: string, env: NodeJS.ProcessEnv = process.env, skipComments = false): CloseTarget {
  command = withoutSubstitutionHeredocBodies(command);
  if (isInertCatHeredoc(command)) return { kind: "none" };
  const { command: shellText, spelled } = dropDataHeredocBodies(command);
  // A dropped body leaves no `<` for blankProseArguments to stop at, so it blanks nothing then (#4105 finding 6).
  const read = parseShellText(shellText, env, skipComments, shellText === command);
  // A body kept out of the shell reading spells a close the tokenizer could not place.
  if (spelled && read.kind === "none") return { kind: "ambiguous", reason: "a heredoc body handed to a program spells an issue close the guard cannot place — run the close on its own" };
  return read;
}

/** A program that decodes, rewrites or interprets text: text built on a line that holds one can turn into anything at run time. */
const TEXT_REWRITERS = /\b(base64|b64|rev|tr|sed|awk|gawk|mawk|perl|python[\d.]*|ruby|node|nodejs|bun|deno|php|lua|tclsh|jq|xxd|od|hexdump|openssl|iconv|uudecode|gunzip|gzip|zcat|bzcat|xzcat|unxz|dc|bc|ed|ex|vi|vim|eval|source|exec|env|xargs|busybox|paste|cut|base32|basenc|dd|fold|head|tail|nl|column|expand|unexpand|fmt|join)\b/;

/**
 * #5224: the commands whose arguments are only read as data, never run, joined into a command line or handed to a shell. A
 * `$name` is read as plain only after one of these (an allow-list: a list of the commands that run their arguments never ends).
 */
const DATA_COMMANDS = new Set([":", "case", "for", "cat", "ls", "wc", "grep", "cd", "test", "[", "[[", "rm", "mkdir", "touch", "cp", "mv", "stat", "diff"]);
const STAGE_KEYWORDS = new Set(["do", "then", "else", "elif", "if", "while", "until", "{", "!"]);

/**
 * #5224: a `$name` at `i` that is read as plain: the argument of a data command (`DATA_COMMANDS`), or the value of an
 * assignment-only stage whose `$name` is followed by no space (`d=$DIR/tmp`, never `GIT_PAGER=$x git …`).
 */
function plainVariableArgument(flat: string, i: number, next: string): boolean {
  const before = flat.slice(0, i);
  const stage = before.slice(Math.max(before.lastIndexOf(";"), before.lastIndexOf("&"), before.lastIndexOf("|"), before.lastIndexOf("\n"), before.lastIndexOf("(")) + 1);
  const words = stage.trim().split(/\s+/).filter(Boolean);
  while (words.length && STAGE_KEYWORDS.has(words[0])) words.shift();
  if (words.length === 1 && /^[A-Za-z_]\w*=$/.test(stage.trim()) && next !== "" && !/\s/.test(next)) return true;
  return words.length > 0 && DATA_COMMANDS.has(words[0]);
}

/** #5224: the line builds a variable out of pieces (`a+=`, a letter-only literal such as `a=g`) or writes a path and reads it back as input: a variable can then spell what a later stage runs. */
function buildsRunnableVariable(s: string): boolean {
  // Only an assignment at a command's start counts (`a=g`, `a+=h`, `export a=g`); `-o BatchMode=yes` is an option of ssh.
  for (const stage of s.split(/[;&|\n(]/)) {
    const words = stage.trim().split(/\s+/);
    while (words.length && (STAGE_KEYWORDS.has(words[0]) || /^(?:export|declare|local|readonly|typeset)$/.test(words[0]))) words.shift();
    for (const w of words) {
      const m = /^[A-Za-z_]\w*(\+?)=(.*)$/.exec(w);
      if (!m) break;
      if (m[1] || (/[A-Za-z]/.test(m[2]) && !m[2].includes("/") && !m[2].includes("$"))) return true;
    }
  }
  if (/<<</.test(s) && /\$[A-Za-z_]/.test(s)) return true;
  const written = new Set([...s.matchAll(/(?:^|[^<>])>{1,2}\s*(\S+)/g)].map(m => m[1]));
  return [...s.matchAll(/(?:^|[^<>])<\s*(\S+)/g)].some(m => written.has(m[1]));
}

/**
 * #5224: the line (quotes already removed) with the parts that run no text-building program and read no variable as code
 * replaced by `:`, or null when a part cannot be read. Each is one reading of a refused line of 2026-12-24:
 * the perl timeout wrapper, `bun test` and `bun <script file>`, an in-place `perl -pi -e s///`, `tr '\n' ' '`, `printf '%s\n'`
 * (a newline ends every argument, so no two join), a case default `*)`, `NAME=$( … )` (its commands stay on the line and are
 * read there), and a `$name` that is a redirect target or the argument of a plain command.
 */
/**
 * #5224: the line writes a file (`>`, `>>`, a here-document target) and names it again as the argument of anything but a plain
 * read (`tail`, `head`, `grep`, `cat`, `wc`, `ls`, `rm`) that no pipe follows: `bash f.sh`, `bun x.ts`, `perl -pi … f`, `bun test --preload ./p.ts`
 * can run or rewrite what the line built (round-3 review). Read on the line before any program is masked.
 */
/** #5313: names a program or the shell reads as code or as a command to run: an assignment to one is no plain path variable. */
const SCRIPT_VAR_DENY = /^(?:GIT|NODE|PYTHON|RUBY|PERL|EDITOR|VISUAL|PAGER|MANPAGER|ZDOTDIR|SHELL|BASH|ENV|IFS|PS\d|PROMPT|SHELLOPTS|CDPATH|LD|DYLD|TMPDIR|LESS|SSH|RSYNC|MAKE|CC|CXX)/;

function runsWrittenFile(flat: string): boolean {
  const norm = (w: string) => w.replace(/^\.\//, "");
  const written = new Set([...flat.matchAll(/(?:^|[^<>])>{1,2}\s*([^\s<>&|;()]+)/g)].map(m => norm(m[1])).filter(w => !w.startsWith("/dev/")));
  if (!written.size) return false;
  const parts = flat.split(/(\|\||&&|[;&|\n])/);
  for (let k = 0; k < parts.length; k += 2) {
    const stage = parts[k];
    const piped = parts[k + 1] === "|";
    const stripped = stage.replace(/\d*>{1,2}\s*[^\s<>&|;()]+/g, " ");
    const words = stripped.trim().split(/\s+/);
    while (words.length && (STAGE_KEYWORDS.has(words[0]) || /^[A-Za-z_]\w*=/.test(words[0]))) words.shift();
    if (!words.slice(1).some(w => written.has(norm(w)) || [...written].some(t => w.endsWith("=" + t) || w.endsWith(":" + t)))) continue;
    if (piped || !/^(?:tail|head|grep|cat|wc|ls|rm)$/.test(words[0] ?? "")) return true;
  }
  return false;
}

function withoutBenignText(flat: string): string | null {
  if (runsWrittenFile(flat)) return null;
  let s = flat
    .replace(/\bperl\s+-e\s+alarm shift;\s*exec @ARGV\s+\d+\s+(?=bun\s+test\b)/g, "")
    .replace(/\bperl\s+-e\s+alarm shift;\s*exec @ARGV(?=\s|$)/g, "timeout")
    .replace(/\bxargs\s+bun\s+test\b|\bbun\s+test\b|\bbun\s+(?!-)[\w.\/-]+\.(?:ts|js|mjs)\b/g, ":")
    // One `-e` and a file operand: with no file `perl -pi` filters stdin, and a second `-e` runs any code (round-3 review).
    .replace(/\bperl\s+-pi(?:\.\w+)?\s+-e\s+(?=s\/[^\s\/]*\/[\w .,:\/-]*\/[gimsu]*\s+[\w.\/][\w.\/-]*\s*(?:[;&)\n]|&&|$))/g, ": ")
    .replace(/\btr\s+\\n\s*(?=[)|;&]|$)/g, ": ")
    .replace(/\b(?:head|tail)\s+-(?:n\s*)?\d+\s+(?=\$?[\w.\/-]+(?:\s|;|$))/g, ": ")
    .replace(/\bprintf\s+%s\\n(?=\s)/g, "printf")
    .replace(/(^|[\s;])\*\)/g, "$1 )");
  if (buildsRunnableVariable(s)) return null;
  const substituted = [...s.matchAll(/(?:^|[\s;&|(])([A-Za-z_]\w*)=\$\(/g)].map(m => m[1]);
  const looped = [...s.matchAll(/(?:^|[\s;&|(])for\s+([A-Za-z_]\w*)\s+in\s/g)].map(m => m[1]);
  for (let m = /\b([A-Za-z_]\w*)=\$\(/.exec(s); m; m = /\b([A-Za-z_]\w*)=\$\(/.exec(s)) {
    const open = m.index + m[0].length - 1;
    const end = closingParen(s, open);
    if (end < 0 || s[open + 1] === "(") return null;
    s = s.slice(0, m.index) + m[1] + "=x; " + s.slice(open + 1, end) + s.slice(end + 1);
  }
  // Only a variable that is a path on this line (assigned a value holding `/`) or a well-known environment one is masked: any other
  // `$f` can hold a script or a command line, which `cat $f | bash` or `bash < $f` runs (round-2 review).
  const known = new Set(["PATH", "HOME", "PWD", "OLDPWD", "TMPDIR", "CLAUDE_JOB_DIR", "USER"]);
  for (const m of s.matchAll(/(?:^|[\s;&|(])([A-Za-z_]\w*)=(\S*\/\S*)/g)) known.add(m[1]);
  // A variable filled by a command's output or a loop is data too, unless a pipe on the line hands text to a shell (`cat $x | bash`).
  if (!/\|\s*(?:\S*\/)?(?:sh|bash|zsh|dash|ksh|ash|xargs|eval|source|env|ssh|sudo)(?=\s|$)/.test(s)) for (const n of [...substituted, ...looped]) known.add(n);
  s = s.replace(/(^|[^<>])([<>]{1,2})\s*\$([A-Za-z_]\w*)[\w.\/-]*/g, (whole: string, lead: string, op: string, name: string) => known.has(name) ? `${lead}${op} f` : whole);
  return s.replace(/(^|[\s;(=])\$([A-Za-z_]\w*)(?=[\s;)\/]|$)/g, (whole: string, lead: string, name: string, offset: number) =>
    known.has(name) && plainVariableArgument(s, offset + lead.length, s[offset + whole.length] ?? "") ? `${lead}v` : whole);
}

/**
 * #5162: text built on this line is inert, so it closes nothing whether or not a shell runs it. The text is one literal print
 * (no second print to join fragments, no `%` format, no escape but `\n` and `\t`), it spells no gh and no close word with its
 * quotes removed, no expansion or glob stands in for a letter (bar `$?`), and no program that decodes or rewrites text is on
 * the line. Anything else keeps the refusal (#4716): a missing literal says nothing about what a decoder or a join will run.
 * #5224: `withoutBenignText` reads the parts of a line that run no text-building program (a timeout wrapper, `bun test`, a
 * plain `$name` argument …) as `:`.
 * #5405: an expansion of a name bound once on the line to a literal reads as that literal (`withLiteralExpansions`), and a
 * `head`/`tail` with a count and no file reads as `:`.
 */
function inertBuiltText(command: string): boolean {
  // #5191: an escaped `\$?` inside a double-quoted `bash -c` string is the inner shell's `$?`, inert as a bare one is.
  const quoted = command.replace(/\\\$\?/g, "$?").replace(/\\"/g, "").replace(/["']/g, "");
  let flat = withoutBenignText(quoted);
  if (flat === null) return false;
  // #5405: an expansion whose value is a literal written on this line is that literal: read it as a word, and the rest as before.
  const literal = withLiteralExpansions(command, flat);
  if (literal === null) return false;
  flat = literal;
  // #5405: `head` and `tail` with a count and no file take lines or bytes of the text they read: a piece of text with no gh and no close word in it holds none.
  flat = flat.replace(/\b(?:head|tail)\s+(?:-[nc]\s*)?-?\d+(?=\s*(?:[;&)]|\d*>|$))/g, ":");
  if (/\\[^nt]/.test(flat) || flat.includes("%") || TEXT_REWRITERS.test(flat) || /(^|[\s;&|(])\.\s/.test(flat)) return false;
  if ((flat.match(/\b(echo|printf)\b/g) ?? []).length > 1) return false;
  return !/gh|clos|[`$*?\[{]/i.test(flat.replace(/\\|\$\?/g, ""));
}

/** #5405: git subcommands that run no program named by an operand; `git -c …` and an option before the subcommand are never read here. */
const GIT_DATA_SUBCOMMANDS = new Set(["commit", "add", "status", "log", "diff", "show", "branch", "tag", "fetch", "push", "pull", "checkout", "switch", "stash", "rev-parse", "worktree"]);

/**
 * #5405: the line with each `$( … )` that sits in an ARGUMENT replaced by the word `SUBST`, or null when the line cannot be read so. The
 * line holds no gh, no close word and no backtick or operator brace; every substitution is an idle read (`idleSubstitution`), at every depth;
 * no command word is, or holds, one; no command that holds one runs its arguments (a shell, `eval`, `perl -e`, `xargs` …); and no argument
 * holding one begins with `-` (an option may name a program). The value of an argument is data to a command that runs none of its
 * arguments, as the value of `$name` there already is, so the line is read as one written with a word in its place.
 */
function withoutArgumentSubstitutions(command: string, env: NodeJS.ProcessEnv): string | null {
  if (SPELLS_GH_OR_CLOSE.test(command.replace(/["'\\]/g, "")) || /github-op/.test(command)) return null;
  if (BACKTICK_OR_OPERATOR_BRACE.test(withoutSingleQuoted(command))) return null;
  let out = "";
  let quote = "";
  let any = false;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote === "'") { out += ch; if (ch === "'") quote = ""; continue; }
    if (ch === "\\") { out += ch + (command[i + 1] ?? ""); i++; continue; }
    if (ch === "'" && quote === "") { quote = "'"; out += ch; continue; }
    if (ch === '"') { quote = quote === '"' ? "" : '"'; out += ch; continue; }
    if (ch !== "$" || command[i + 1] !== "(") { out += ch; continue; }
    const end = closingParen(command, i + 1);
    if (end < 0 || command[i + 2] === "(" || parseShellText(command.slice(i + 2, end), env, false).kind !== "none") return null;
    out += "SUBST";
    any = true;
    i = end;
  }
  if (!any) return null;
  if (writesAFile(out)) return null;
  const commands = tokenizeShell(out, true);
  if (!commands) return null;
  for (const words of commands) {
    let h = 0;
    while (h < words.length && (ASSIGNMENT.test(words[h].text) || (!words[h].quoted && LOOP_KEYWORDS.has(words[h].text)))) h++;
    // A word that begins with a substitution may be an option naming a program (`--ext-diff`, `--compress-program=…`), unless its command takes no such option.
    const plainRead = !!words[h] && !words[h].quoted && !words[h].meta && (words[h].text === "echo" || words[h].text === "for" || (IDLE_HEADS.has(words[h].text) && words[h].text !== "sort"));
    for (const [k, w] of words.entries()) {
      if (!w.text.includes("SUBST")) continue;
      // An assignment of a substitution is `onlyIdleAssignments`'s to read, with the nested reads it pins; a bare `$name` after a substitution is read as a command head (#5297).
      if (k <= h || /^-/.test(w.text) || (/^SUBST/.test(w.text) && !plainRead) || words.slice(k + 1).some(x => x.meta && !x.quoted && x.text.startsWith("$"))) return null;
    }
    if (h >= words.length) continue;
    const head = words[h];
    if (head.quoted || head.meta) return null;
    const gitData = head.text === "git" && !!words[h + 1] && !words[h + 1].quoted && !words[h + 1].meta && GIT_DATA_SUBCOMMANDS.has(words[h + 1].text) && !words.slice(h + 2).some(w => runsAProgram(w, true));
    if (runsItsArguments(words, out) || (!gitData && !runsAScriptFile(words, out) && mayRunQuotedText([words]))) return null;
  }
  return out;
}

/** #5405: a literal value on a line that cannot, alone or beside another, spell a gh command or a close word. */
const LITERAL_VALUE = /^[\w.\/@:#,+=%~ -]*$/;
const SPELLS_GH_OR_CLOSE = /gh|github|clos|fix|resolv/i;
/** #5405: a redirect to a file (not `>&N` or `/dev/null`). */
const WRITES_A_FILE = /(?:^|[^<>-])\d*&?>{1,2}\s*(?!&|\/dev\/null)[^\s>]/;
/** `>` inside single quotes is text (a sed script, a grep pattern) unless a shell is handed the string (`bash -c`). */
function writesAFile(command: string): boolean {
  // #5405: `tee`, `tee -a` and `sponge` write the file their operand names, as `>` does.
  if (/(?:^|[\s;&|(])(?:tee|sponge)(?=\s|$)/.test(withoutSingleQuoted(command))) return true;
  return WRITES_A_FILE.test(/\b(?:bash|sh|zsh|dash|ksh|ash)\b[^;&\n]*\s-[a-zA-Z]*c\s/.test(command) ? command : withoutSingleQuoted(command));
}
const LITERAL_WORDS = /(?:"[^"$`\\]*"|'[^']*'|[^\s;"'$`\\()|&<>*?\[{}]+)/g;

/**
 * #5405: `flat` (the line with quotes removed) with every expansion of a name bound once, on this line, to a literal written on it
 * replaced by the word `x`: a `for` list of literals, `NAME=literal`, or `$1`…`$9` set by one `set --` of those. The value of
 * such an expansion is on the line, read as the text it is. Returns null when one is glued to a word character (`g$h` joins pieces),
 * a name is bound twice or by a command that reads it from elsewhere, or a literal spells gh or a close word. An expansion of any other
 * name is left in place, for the caller to refuse as before.
 */
function withLiteralExpansions(command: string, flat: string): string | null {
  if (!/\$/.test(flat)) return flat;
  // A line that writes a file may run what it wrote under a name an expansion completes (`bash /tmp/$f` after `echo x >> /tmp/c.txt`): the value is read from nowhere here.
  if (writesAFile(command)) return flat;
  // #4794 stays refused: a loop of prints piped into a shell hands it the text, whatever its names are bound to.
  if (/\|\s*(?:\S*\/)?(?:sh|bash|zsh|dash|ksh|ash|xargs|eval|source|env|ssh|sudo)(?=\s|$)/.test(command)) return flat;
  if (/(?:^|[\s;&|(])(?:read|mapfile|readarray|getopts|eval|unset|shift|declare|typeset|local|readonly|source|printf\s+-v)(?=[\s;&|)]|$)/.test(command)) return flat;
  const literal = (word: string): string | null => {
    const inner = /^"[^"]*"$|^'[^']*'$/.test(word) ? word.slice(1, -1) : word;
    return LITERAL_VALUE.test(inner) && !SPELLS_GH_OR_CLOSE.test(inner) ? inner : null;
  };
  const bound = new Map<string, boolean>();
  const bind = (name: string, ok: boolean) => bound.set(name, bound.has(name) ? false : ok);
  for (const m of command.matchAll(/(?:^|[\s;&|(])for\s+([A-Za-z_]\w*)\s+in\s+((?:"[^"$`\\]*"|'[^']*'|[^\s;"'$`\\()|&<>*?\[{}]+)(?:\s+(?:"[^"$`\\]*"|'[^']*'|[^\s;"'$`\\()|&<>*?\[{}]+))*)\s*(?=;|\n)/g)) {
    bind(m[1], (m[2].match(LITERAL_WORDS) ?? []).every(w => literal(w) !== null));
  }
  for (const m of command.matchAll(/(?:^|[\s;&|(])([A-Za-z_]\w*)=("[^"$`\\]*"|'[^']*'|[^\s;"'$`\\()|&<>*?\[{}]*)(?=[\s;&|)]|$)/g)) bind(m[1], literal(m[2]) !== null);
  // A name assigned or looped over in any other way (`NAME=$(…)`, a second assignment) is not bound: the count above sees every `NAME=` and `for NAME in`.
  for (const m of command.matchAll(/(?:^|[\s;&|(])([A-Za-z_]\w*)=/g)) if (!bound.has(m[1])) bound.set(m[1], false);
  for (const m of command.matchAll(/(?:^|[\s;&|(])([A-Za-z_]\w*)\+=/g)) bound.set(m[1], false);
  const sets = [...command.matchAll(/(?:^|[\s;&|("'])set\s+--\s+([^;&|\n"')]*)/g)];
  const positional = sets.length === 1 && /^[\w$@.\/#:,+=% -]*$/.test(sets[0][1]) && sets[0][1].trim().split(/\s+/).every(w => w === "" || (/^\$(?:\{?[A-Za-z_]\w*\}?)$/.test(w) ? bound.get(w.replace(/[${}]/g, "")) === true : literal(w) !== null));
  const unescapedPositional = /(?:^|[^\\])\$[1-9]/.test(command);
  let glued = false;
  const out = flat.replace(/\\?\$(?:\{([A-Za-z_]\w*|[1-9])\}|([A-Za-z_]\w*|[1-9]))/g, (whole: string, braced: string | undefined, plain: string | undefined, at: number) => {
    const name = braced ?? plain ?? "";
    const isPositional = /^[1-9]$/.test(name);
    const ok = isPositional ? positional && !unescapedPositional && whole.startsWith("\\") : bound.get(name) === true;
    if (!ok) return whole;
    // `g$h` and `$a$b` join pieces; `${x}y` too. A bound expansion stands alone between non-word characters.
    if (/\w/.test(flat[at - 1] ?? "") || /\w/.test(flat[at + whole.length] ?? "") || flat[at - 1] === "$" || flat[at - 1] === "\\") glued = true;
    return "x";
  });
  return glued ? null : out;
}

/**
 * #5181: text that is exactly one `$( … )` or `$(( … ))` whose commands, at every depth of `$( )`, are plain read commands
 * (`idleReadLine`). An arithmetic expansion is read as the substitutions it holds: its own operators run nothing.
 */
function idleSubstitution(text: string): boolean {
  if (!text.startsWith("$(") || closingParen(text, 1) !== text.length - 1) return false;
  if (text.startsWith("$((")) {
    if (closingParen(text, 2) !== text.length - 2) return false;
    return idleReadLine("echo " + text.slice(3, -2).replace(/[;|&<>]/g, " "));
  }
  return idleReadLine(text.slice(2, -1));
}

/**
 * #5181: the text with each unquoted `NAME=$( … )` or `NAME=$(( … ))` whose substitution is idle (`idleSubstitution`) replaced by
 * `NAME=x`. An assignment runs only its substitution, and an idle one closes nothing, so the rest of the line is read alone; the
 * reading of a substitution inside one (which the head check refuses as unreadable) is no longer asked. Quoted text is kept as it is.
 */
/** #5181: the text ends in `NAME=` at a command's start (after `;`, `&`, `|`, `(`, a newline or earlier assignments), never an argument such as `--filter name=`. */
function assignmentPrefix(out: string): boolean {
  let start = 0;
  for (let k = out.length - 1; k >= 0; k--) if (";&|(\n".includes(out[k])) { start = k + 1; break; }
  // #5313: a bare `{` that opens a command group is no part of the assignment's word: `{ p=$(cat x); … }` assigns as `p=$(cat x)` does.
  return /^\s*(?:\{\s+)?(?:[A-Za-z_]\w*=\S*\s+)*[A-Za-z_]\w*=$/.test(out.slice(start));
}

function withoutIdleAssignedSubstitutions(text: string): string {
  let out = "";
  let quote = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote === "'") { out += ch; if (ch === "'") quote = ""; continue; }
    if (ch === "\\") { out += ch + (text[i + 1] ?? ""); i++; continue; }
    if (ch === "'" && quote === "") { quote = "'"; out += ch; continue; }
    if (ch === '"') { quote = quote === '"' ? "" : '"'; out += ch; continue; }
    if (quote === "" && ch === "$" && text[i + 1] === "(" && assignmentPrefix(out)) {
      const end = closingParen(text, i + 1);
      if (end > 0 && idleSubstitution(text.slice(i, end + 1))) { out += "x"; i = end; continue; }
    }
    out += ch;
  }
  return out;
}

/** #5285: a command that hands its text to another program, or whose first word is a wrapper that runs the next one: a body holding one is read as it was. */
const BODY_RUNNERS = /(?:^|[^\w.-])(?:eval|exec|coproc|trap|git|xargs|sh|bash|zsh|dash|ksh|env|ssh|sudo|busybox|command|builtin|timeout|nohup|nice|time|stdbuf|setsid|watch|flock|find|parallel|awk|gawk|mawk|sed|perl|python[\d.]*|ruby|node|nodejs|bun|deno|php|lua|base64|b64|xxd|openssl|iconv|uudecode)(?![\w.-])/;

/**
 * #5285: whether the body of a `bash -c '…'` string closes nothing, whatever expansions it holds. It names no `gh` and no
 * close word (read with its quotes removed, and again with each expansion taken out, so an expansion cannot join the letters),
 * runs no program that runs text (`BODY_RUNNERS`), and every command in it starts with a literal word: no `$x` or `$(…)` is
 * the program, so nothing the body builds can be gh. A sourced file is never opened: the guard reads no script file, a
 * `bash x.sh` and a `bash -c '. x.sh'` alike, so a close inside it is not seen on main either. The checks below only refuse a body that
 * builds the text it sources.
 */
function shellBodyCloseless(body: string): boolean {
  const flat = body.replace(/["'\\]/g, "");
  const bare = flat.replace(/\$\([^()]*\)|\$\{[^}]*\}|\$[A-Za-z_?@*#!$0-9]\w*|`[^`]*`/g, "");
  if (/gh|clos/i.test(flat) || /gh|clos/i.test(bare) || BODY_RUNNERS.test(flat)) return false;
  if (body.includes("`")) return false;
  // A body that builds text and sources it itself (`. <(printf …)`, `printf … > f; . f`, `… | . /dev/stdin`).
  if (/[<>]\(|\/dev\/(?:stdin|fd)/.test(body)) return false;
  const sources = /(?:^|[;&|(\s{])(?:source|\.)\s/.test(body);
  if (sources && (/\btee\b|(?:^|[^|])\|\s*(?:source|\.)\s/.test(body) || /\d*>>?\s*(?!\/dev\/null|&\d)/.test(body.replace(/\d*>>?\s*(?:\/dev\/null|&\d)/g, "")))) return false;
  // Each command starts after a separator, a group or an opening `$(` or backtick: its first word, past assignments and keywords, is a plain name.
  for (const part of body.split(/[;&|\n(`{]+/)) {
    let words = part.trim().split(/\s+/).filter(Boolean);
    while (words.length && (/^[A-Za-z_]\w*=/.test(words[0]) || /^(?:do|then|else|elif|if|while|until|!|\}|\))$/.test(words[0]))) words = words.slice(1);
    if (words.length && !/^[A-Za-z0-9_.\/-]+$/.test(words[0]) && !/^["'][^$`]*$/.test(words[0])) return false;
  }
  return true;
}

/** #5313: the heads whose commands only print, read or wait: none of them runs a file or text it is handed. */
const PLAIN_HEADS = /^(?:echo|printf|sleep|true|false|cd|ls|cat|head|tail|wc|grep|egrep|fgrep|date|pwd|test|\[|basename|dirname|tr|cut|stat|file|diff|cmp|:|for|do|done|then|fi|if|while|until|!)$/;

/**
 * #5313: every command of the line (the shell body already cut out) is a plain head from PLAIN_HEADS, with `nohup` stepped over, and
 * the line holds no substitution, backtick, `<`, `tee`, assignment or glob head: nothing on it runs a file or hands text to a shell.
 */
function outerOnlyPlain(line: string): boolean {
  // Single-quoted text is data. A double-quoted word still expands, so a substitution in one refuses; other text in either is read as a blank word.
  const unsingled = line.replace(/'[^']*'/g, "''");
  if (/[`<]|\$\(|\$\{/.test(unsingled)) return false;
  const unquoted = unsingled.replace(/"[^"]*"/g, '""');
  // A bare `(` or `)` word groups commands in a subshell: the commands inside are read as the rest are. Any other parenthesis refuses.
  const ungrouped = unquoted.replace(/(^|[\s;&|])[()](?=[\s;&|]|$)/g, "$1 ");
  if (/[()]|\\/.test(ungrouped)) return false;
  // A redirect target is a literal name: `> run$U.sh`, `> r[u]n.sh` and `> $f.sh` write a file whose name the line never spells.
  for (const r of ungrouped.matchAll(/&>([^\s]*)|\d*>>?[|&]?[ \t]*([^\s<>&|;()]*)/g)) if (!/^[\w.\/-]+$/.test(r[1] ?? r[2] ?? "")) return false;
  // The redirects go first: `2>&1` holds an `&` that would otherwise split the line.
  const bare = ungrouped.replace(/\d*>&\d+|&>[^\s]*|\d*>>?[|&]?[ \t]*[^\s<>&|;()]*/g, " ");
  return bare.split(/&&|\|\||[;&|\n]+/).every(seg => segmentIsPlain(seg, false));
}

/** #5313: one command of a line is plain: a keyword (`do`, `then`, `if`, `!`) is stepped over, so the command after it is the one read. */
function segmentIsPlain(seg: string, allowShells: boolean): boolean {
  const words = seg.trim().split(/\s+/).filter(Boolean);
  while (words.length > 0 && /^(?:do|then|else|elif|if|while|until|!|time)$/.test(words[0])) words.shift();
  if (words[0] === "nohup") words.shift();
  // `git <read subcommand>` prints from the repository, as idleReadLine reads it; an option before the subcommand (`-c`, `--exec-path`) is not read.
  if (words[0] === "git") return !!words[1] && GIT_READ.has(words[1]);
  const head = (words[0] ?? "").replace(/["']/g, "");
  return words.length === 0 || (allowShells && (head === "bash" || head === "sh")) || PLAIN_HEADS.test(head);
}

/**
 * #5285: the command with each `bash -c '<literal body>'` whose body closes nothing (`shellBodyCloseless`) read as `bash -c ':'`.
 * Only a body in one pair of single quotes is read: a double-quoted one is expanded by this shell first. A shell on either end of a
 * pipe is left as it is (its body prints into, or reads, text the rest of the line runs), and so is a body that sources a file
 * when the rest of the line writes or reads one (`printf … > f; bash -c '. f'`).
 */
function withoutQuietShellBodies(command: string): string {
  return command.replace(/(^|[\s;&|(])((?:\S*\/)?(?:bash|sh|zsh|dash|ksh)(?:\s+-[A-Za-z]+)*?\s+-[A-Za-z]*c[A-Za-z]*\s+)'([^']*)'(?=[\s;&|)]|$)/g,
    (whole: string, lead: string, head: string, body: string, offset: number, all: string) => {
      const before = all.slice(0, offset + lead.length).trimEnd();
      const after = all.slice(offset + whole.length).trimStart();
      if (/(?:^|[^|])\|$/.test(before) || /^\|(?!\|)/.test(after)) return whole;
      const outer = all.slice(0, offset + lead.length) + all.slice(offset + whole.length);
      // #5313: a body's `bash x.sh a b` on a literal script is read as `true` when the rest of the line holds only plain commands (outerOnlyPlain),
      // never names that script, and the body's other commands are plain too: nothing written by either can be the file that runs. Only `-e`, `-u`, `-x` flags are read.
      const bodyPlain = !/[>`<]|\$\(/.test(body) && body.split(/[;&|\n]+/).every(seg => segmentIsPlain(seg, true));
      const flat = outer.replace(/["'\\]/g, "");
      const scrubbed = !bodyPlain || !outerOnlyPlain(outer) ? body : body.replace(/(^|[;&|\n]\s*)(?:bash|sh) (?:-[eux]+ )*([\w.\/-]+\.sh)((?: (?:[\w.\/:=#,+-]+|"[^"$`\\]*"))*)(?=\s*(?:[;&|\n]|$))/g,
        (w: string, pre: string, script: string) => flat.toLowerCase().includes((script.split("/").pop() ?? script).toLowerCase()) ? w : `${pre}true`);
      if (!shellBodyCloseless(scrubbed)) return whole;
      if (/(?:^|[;&|(\s])(?:source|\.)\s/.test(body) && /[<>]|\btee\b/.test(outer)) return whole;
      // A body that prints, when the line redirects or substitutes its stdout: what it prints may be run by the rest of the line.
      // #5313: unless the rest of the line holds only plain commands and the body writes no file: what it prints goes to a file no command of the line runs.
      if (/\b(?:printf|echo)\b/.test(body) && /[<>`]|\$\(|\btee\b/.test(outer) && !(outerOnlyPlain(outer) && !/[>`<]|\$\(|\btee\b/.test(body))) return whole;
      return `${lead}true`;
    });
}

/**
 * #5313: the process-group timeout wrapper the fleet's battery scripts spell as one `perl -e '…' <seconds>`. Its program is fixed
 * text that forks, arms an alarm and execs its operands: it runs what it is handed as `timeout` does, and nothing else. Read as a
 * shell, its `$SIG{$_}=sub{…}` looked like an expansion head and refused every line that ran a shell under it. The match is the whole
 * program, statement by statement, so a program with one more statement (a `system`, a backtick) is no match and stays a runner.
 */
const LONG_TIMEOUT_WRAPPER = new RegExp(String.raw`\bperl -e '\$t=shift; defined\(\$p=fork\) or die; if\(!\$p\)\{setpgrp; exec @ARGV; exit 127\} setpgrp\(\$p,\$p\); \$SIG\{\$_\}=sub\{kill TERM=>-\$p;(?: sleep \d+; kill KILL=>-\$p;)? exit 142 if \$_\[0\] eq "ALRM"; \$SIG\{\$_\[0\]\}="DEFAULT"; kill \$_\[0\]=>\$\$\} for qw\([A-Z ]+\); alarm \$t; waitpid \$p,0(?:; exit\(\$\?&127 \? 128\+\(\$\?&127\) : \$\?>>8\))?' (\d+)(?=\s)`, "g");
function withoutLongTimeoutWrapper(command: string): string {
  return command.replace(LONG_TIMEOUT_WRAPPER, "timeout $1");
}

/**
 * #5313: `bash -n <one word>` reads the script and runs nothing (noexec), so the stage is read as `:`. Only the bare `-n` flag and
 * one operand word match: `-n` beside `-c` or any other flag, or a shell with no operand (it reads stdin), is left as typed.
 */
const SYNTAX_CHECK = /(^|[\s;&|(])(?:\S*\/)?(?:bash|sh|zsh|dash|ksh) -n (?:"?\$(\w+)"?|"?\$\{(\w+)\}"?|([\w.\/~-]+))(?=[\s;&|)]|$)/g;
function withoutSyntaxChecks(command: string): string {
  // An operand variable is read only when this line gives it one literal path and spells its name nowhere else: `F=+n; bash -n $F x.sh` runs x.sh.
  return command.replace(SYNTAX_CHECK, (whole: string, lead: string, v1?: string, v2?: string) => {
    const name = v1 ?? v2;
    return name === undefined || nameFixedOnce(command, name, /[\w.\/~][\w.\/~-]*/.source) ? `${lead}:` : whole;
  });
}

/**
 * #5313: `name` is assigned one literal value (`valueSource` a regex source) by a statement of its own that always runs, and its name is spelled
 * nowhere else but behind a `$`. Quotes and backslashes are taken out first, so `printf -v CM''D` and `for F'' in` count as the name spelled.
 */
function nameFixedOnce(command: string, name: string, valueSource: string, chain = false): false | "plain" | "chained" {
  const flat = command.replace(/["'\\]/g, "");
  // With `chain`, an assignment joined by `&&` is read too: it runs only when the commands before it succeed, so a use is safe only within that same chain.
  const assign = new RegExp(`(?:^|[;\\n]${chain ? "|&&" : ""})[ \\t]*${name}=${valueSource}[ \\t]*(?=$|[;\\n]${chain ? "|&&" : ""})`, "g");
  const found = [...flat.matchAll(assign)];
  if (found.length !== 1) return false;
  // A conditional (`a && N=x`, `then N=x`), a group or a function body (`{`, `(`) may never run the assignment.
  const before = flat.slice(0, found[0].index).trimEnd();
  if (/(?:[&|({]|\b(?:then|do|else|elif))$/.test(before)) return false;
  // Inside an open compound command (`if false; then true; N=x; fi`, a loop) the assignment may never run: the words that open and close one must balance before it.
  const words = (re: RegExp) => before.match(re)?.length ?? 0;
  if (words(/\(/g) !== words(/\)/g) || words(/\{/g) !== words(/\}/g)) return false;
  // A name can be set through a name spelled in pieces (`printf -v "$a$b"`, `declare "$a$b=x"`, `read "$a$b"`): any command that sets a variable by name refuses the line.
  const LEAD = String.raw`(?:^|[;&|\n({]|\b(?:then|do|else))[ \t]*`;
  if (new RegExp(`${LEAD}(?:printf[ \\t]+-v|declare|typeset|local|export|readonly|read|mapfile|readarray|getopts)(?=[\\s;&|)]|$)[^;&|\\n]*\\$`).test(flat) || new RegExp(`${LEAD}(?:eval|source|\\.)(?=[\\s;&|)]|$)`).test(flat)) return false;
  if (words(/\b(?:if|for|while|until|case|select)\b/g) !== words(/\b(?:fi|done|esac)\b/g)) return false;
  if ((flat.replace(new RegExp(`\\$\\{?${name}\\}?`, "g"), "").match(new RegExp(`\\b${name}\\b`, "g")) ?? []).length !== 1) return false;
  return found[0][0].trimStart().startsWith("&&") ? "chained" : "plain";
}

function parseShellText(command: string, env: NodeJS.ProcessEnv, skipComments: boolean, blankProse = true): CloseTarget {
  command = withoutSyntaxChecks(withoutLongTimeoutWrapper(command));
  command = withoutQuietShellBodies(command);
  if (blankProse) command = blankProseArguments(command);
  command = resolveScriptVars(withoutSearches(command));
  // A close built as text and run holds no close to detect (#4716).
  // #5162: text built on a line that names no gh, no close word (read with its quotes removed, as the shell will) and no expansion or glob (bar `$?`) cannot spell a close: it closes nothing, run or not.
  const runs = runsBuiltText(command);
  if (runs && inertBuiltText(command)) return { kind: "none" };
  if (runs) return { kind: "ambiguous", reason: "text built by printf or echo is run by this line (a shell, an expansion head or an eval), so what it closes cannot be read — run the close on its own" };
  // Detection is deliberately loose and requires NOTHING after `close`. The
  // previous version demanded `close\s+(\d+)`, so `gh issue close --repo a/b 23`
  // — flag first, number last, which gh accepts — matched nothing, returned
  // "no close here", and the guard stepped aside entirely. A detector that
  // can under-match is a bypass; a detector that over-matches is at worst an
  // inconvenient refusal.
  // Detected on the raw text AND on the words the shell will build from it:
  // `g''h issue close` has no `gh` in its raw text, and answering "none" there
  // steps the guard aside for a close that runs.
  // #5181: read without the idle assigned substitutions (`t=$(date -f x "$(date)" +%s); bash run.sh`): they run no gh.
  if (!CLOSE_INVOCATION.test(command) && !wordsMentionClose(withoutIdleAssignedSubstitutions(command), 0)) return { kind: "none" };
  // #4906: no word spells a close, and every command is a plain read, at any depth of `$( )`: no gh runs.
  if (!CLOSE_INVOCATION.test(command) && !CLOSE_INVOCATION.test(allWordsText(command)) && idleReadLine(command)) return { kind: "none" };

  const ambiguous = (reason: string): CloseTarget => ({ kind: "ambiguous", reason });

  // A comment command (`skipComments`, set by the hook) is not a close, but the
  // line may hold one beside it (#4135): when no OTHER command of the line
  // closes or could close, the comment's own text decides nothing.
  if (skipComments) {
    const beside = collectCloses(command, env, 0, true);
    if (!beside.problem && beside.closes.length === 0 && beside.unresolved === 0) return { kind: "none" };
  }

  // Indirection that cannot be resolved from the source text. `gh` acts on
  // the expanded command; we only ever see what was typed.
  // #5062: a backtick or `${` in single quotes is text; a `$(` there still refuses, since `bash -c '...'` runs it.
  if ((/\$\(/.test(command) || BACKTICK_OR_OPERATOR_BRACE.test(withoutSingleQuoted(command))) && !onlyIdleAssignments(command)) {
    // #5405: a line with no gh and no close word whose substitutions are idle reads and sit in arguments is read with a word in their place.
    const masked = withoutArgumentSubstitutions(command, env);
    if (masked !== null) return parseShellText(masked, env, skipComments, false);
    return ambiguous("a command substitution makes the target unreadable — run the close on its own");
  }
  if (/\beval\b/.test(command)) return ambiguous("an eval makes the target unreadable — run the close on its own");

  // Split on separators rather than rejecting them outright, so an ordinary
  // `cd somewhere && gh issue close 23 --repo a/b` still gets vetted. Exactly
  // one segment may be closing an issue: two let the issue number from one be
  // paired with the repository from the other, which is the bypass that
  // prompted all of this.
  const closing = command.split(/[;|&\n]+/).filter(s => CLOSE_INVOCATION.test(s));
  if (closing.length === 0) {
    // #4906: the quotes are named only when a word, once its quotes are gone, spells the close; otherwise an expansion is what the guard cannot place.
    if (!CLOSE_INVOCATION.test(allWordsText(command))) return ambiguous("an expansion in a command word could stand for gh or its verb, so what this line closes cannot be read — run the close on its own");
    return ambiguous("the close is spelled with quotes or escapes inside its words, which the guard will not read — write `gh issue close` plainly, on its own");
  }
  if (closing.length !== 1) {
    return ambiguous(`${closing.length} issue closes in one command — run them separately so each can be checked`);
  }
  // The textual split above stays as a second, deliberately blunt layer: a
  // quoted separator before a second close still refuses. What follows reads
  // the WORDS (tokenizeShell), so flags, the issue number and the repository
  // come only from where gh reads them (#4121). Anything it cannot place is
  // refused, never guessed.
  const found = collectCloses(command, env, 0, skipComments);
  if (found.problem) return ambiguous(`${found.problem}`);
  // Every command that mentioned a close was a gh command reading as another subcommand (a path or a flag value holding the word): nothing closes (#4697).
  // Round 6 allow-list: `none` only when every simple command of the line is a plain unquoted `gh issue <non-close verb>`.
  // Anything that could change what `gh` resolves to (an assignment, `export`, `PATH`, `alias`, `function`, `eval`, a definition,
  // a subshell, an expansion or a quote in a head) is not such a command, so it keeps reading `ambiguous` as on main.
  if (found.closes.length === 0 && found.unresolved === 0 && found.others > 0 && allPlainSettledGh(command, env)) return { kind: "none" };
  if (found.closes.length !== 1 || found.unresolved > 0) {
    return ambiguous(
      found.closes.length > 1
        ? `${found.closes.length} issue closes in one command — run them separately so each can be checked`
        : "a close appears here in a form this guard cannot place — run the close on its own, spelled `gh issue close <number> --repo owner/name`",
    );
  }
  const only = found.closes[0];

  // An inline or exported GH_REPO is honoured by gh and invisible to the words
  // above. Measured: with the session's GH_REPO set to this repo,
  // `GH_REPO=unprotected/x gh issue close 23` resolved to this repo while gh
  // would have closed it in unprotected/x. Reading the assignment properly
  // means tracking shell variable scope, so refuse instead.
  //
  // Tested against the WHOLE command, not the closing segment
  // (`export GH_REPO=x && gh issue close 23` splits on `&&`), and only when the
  // close names no repository of its own: an explicit --repo beats GH_REPO in
  // gh too, so there is no differential left to refuse.
  if ((/\bGH_REPO\b/.test(command) || /\bGH_REPO\b/.test(allWordsText(command))) && !only.explicitRepo) {
    return ambiguous("GH_REPO is being set inside the command, which the guard cannot follow — pass --repo owner/name instead");
  }
  return { kind: "one", issue: only.issue, repo: only.repo };
}

export function parseRepoSlug(command: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  // `gh` falls back to GH_REPO when no flag is given.
  const fallback = () => validSlug(env.GH_REPO?.trim());
  const commands = tokenizeShell(command);
  if (!commands) {
    // An open quote: a close nested inside another shell string, handed over
    // as a fragment. Best reading, last --repo wins.
    const matches = [...command.matchAll(/(?:--repo|-R)[\s=]+['"]?([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+)/g)];
    return matches.length ? validSlug(matches[matches.length - 1][1]) : fallback();
  }
  // Global, and keep the last — `gh` lets a later flag override an earlier one.
  // Only words gh reads as flags count: the value of --comment is skipped.
  let seen = false;
  let explicit: string | undefined;
  for (const command of commands) {
    // Only a gh command's flags are gh's: `echo --repo evil/x; gh issue close 23` names no repository (#4135).
    const words = ghCommand(command);
    if (!words) continue;
    for (let i = 0; i < words.length; i++) {
      const flag = readGhFlag(words, i);
      if (flag === null || flag === "help" || "bad" in flag) continue;
      i = flag.next;
      if (flag.name === "repo") {
        seen = true;
        explicit = validSlug(flag.value);
      }
    }
  }
  return seen ? explicit : fallback();
}

/**
 * Strip credential-shaped substrings from text that is about to be printed.
 *
 * Hook output lands in transcripts and, downstream, in issue comments. An API
 * error can carry the request URL, and a base URL given as
 * `https://user:token@host` would put a secret somewhere durable. Cheap
 * insurance at the one place that prints an upstream error verbatim (#140).
 */
export function redactSecrets(text: string): string {
  return String(text)
    .replace(/\b(gh[pousr]_|github_pat_)[A-Za-z0-9_]+/g, "$1[REDACTED]")
    .replace(/\/\/[^/@\s]+:[^/@\s]+@/g, "//[REDACTED]@");
}
