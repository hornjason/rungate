import { readdirSync, readFileSync, existsSync, statSync } from 'fs';
import { join } from 'path';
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

/**
 * #4105: the detector reads shell words, not substrings.
 *
 * `GH_CLOSE` alone matched `gh`, `issue`, `close` anywhere in a segment, so
 * those words inside a quoted PR title or body made `gh pr create` read as a
 * close, and a backtick in the body then made it "unreadable". A segment is
 * a close when, after quote removal, `gh` is followed by `issue` and then
 * `close` as its first two subcommand words (`-R/--repo` may stand before or
 * between them). Anything this cannot split into words — an unbalanced quote,
 * a heredoc — falls back to the old substring test, so doubt still fails
 * closed. A dynamic word (`$x`, `$(..)`, a backtick) in a subcommand position
 * reads as a close for the same reason. A quoted argument of a command that is
 * not `gh` is read as a command of its own, so `bash -c "<close>"` stays one.
 */
type ShellWord = { value: string; dynamic: boolean };
type ShellSegment = { raw: string; words: ShellWord[] };

/** Splits on `; | & ( )` and newlines outside quotes; null when it cannot. */
function splitShellSegments(command: string): ShellSegment[] | null {
  const segments: ShellSegment[] = [];
  let words: ShellWord[] = [];
  let segStart = 0;
  let value = "";
  let dynamic = false;
  let inWord = false;
  const endWord = () => {
    if (inWord) words.push({ value, dynamic });
    value = "";
    dynamic = false;
    inWord = false;
  };
  const endSegment = (at: number) => {
    endWord();
    if (words.length) segments.push({ raw: command.slice(segStart, at), words });
    words = [];
    segStart = at + 1;
  };
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (c === "\\") {
      if (command[i + 1] === "\n") { i++; continue; }
      if (i + 1 < command.length) { value += command[++i]; inWord = true; }
      continue;
    }
    if (c === "'") {
      const end = command.indexOf("'", i + 1);
      if (end < 0) return null;
      value += command.slice(i + 1, end);
      inWord = true;
      i = end;
      continue;
    }
    if (c === '"') {
      inWord = true;
      let j = i + 1;
      for (; j < command.length && command[j] !== '"'; j++) {
        if (command[j] === "\\" && j + 1 < command.length) {
          const n = command[j + 1];
          if (n === "\n") { j++; continue; }
          if ("$`\"\\".includes(n)) { value += n; j++; continue; }
        }
        if (command[j] === "$" || command[j] === "`") dynamic = true;
        value += command[j];
      }
      if (j >= command.length) return null;
      i = j;
      continue;
    }
    if (c === "#" && !inWord && !/\d/.test(command[i + 1] ?? "")) {
      // A comment runs to the newline and holds no command. Without this a
      // quote inside one (`# it's`) opens a span that hides a later close.
      // `#23` stays a word: #140 pins it as vetted, though bash would read
      // it as a comment, and treating it as a word can only refuse more.
      while (i + 1 < command.length && command[i + 1] !== "\n") i++;
      continue;
    }
    if (c === "<" && command[i + 1] === "<") return null;
    if (c === "$" && command[i + 1] === '"') { inWord = true; continue; } // `$"..."` quotes like `"..."`
    if (c === "$" && command[i + 1] === "'") {
      // `$'...'` (ANSI-C): `\'` and `\\` stay inside; any other escape could
      // spell a different character, so the word is marked dynamic.
      let j = i + 2;
      let text = "";
      const simple: Record<string, string> = { n: "\n", t: "\t", r: "\r", a: "\x07", b: "\b", e: "\x1b", f: "\f", v: "\v", "\\": "\\", "'": "'", '"': '"' };
      for (; j < command.length && command[j] !== "'"; j++) {
        if (command[j] === "\\" && j + 1 < command.length) {
          const rest = command.slice(j + 1);
          const hex = rest.match(/^(?:x([0-9a-fA-F]{1,2})|u([0-9a-fA-F]{1,4})|U([0-9a-fA-F]{1,8}))/);
          const oct = rest.match(/^[0-7]{1,3}/);
          if (hex) {
            const digits = hex[1] ?? hex[2] ?? hex[3];
            const code = parseInt(digits, 16);
            text += code <= 0x10ffff ? String.fromCodePoint(code) : "";
            j += hex[0].length;
            continue;
          }
          if (oct) { text += String.fromCharCode(parseInt(oct[0], 8) & 0xff); j += oct[0].length; continue; }
          if (simple[rest[0]] !== undefined) { text += simple[rest[0]]; j++; continue; }
          dynamic = true; // an escape this does not decode: the text is not what bash builds
          j++;
        }
        text += command[j];
      }
      if (j >= command.length) return null;
      value += text;
      inWord = true;
      i = j;
      continue;
    }
    if (c === "$" || c === "`") {
      // `$(` and a backtick open a command we cannot read: record the dynamic
      // word first, so a subcommand position holding it is still seen.
      value += c;
      dynamic = true;
      inWord = true;
      if (c === "`" || command[i + 1] === "(") endSegment(i);
      continue;
    }
    if (c === ";" || c === "|" || c === "&" || c === "\n" || c === "(" || c === ")") { endSegment(i); continue; }
    if (c === " " || c === "\t" || c === "\r") { endWord(); continue; }
    value += c;
    inWord = true;
  }
  endSegment(command.length);
  return segments;
}

const MAX_NESTED_WORD_DEPTH = 3;

const isGhWord = (w: ShellWord) => !w.dynamic && /^(?:[^=\s]*\/)?gh$/.test(w.value);

/**
 * A close reading `gh [flags] issue [flags] close` out of the words after a
 * command word. `lenient` is for a real `gh`, where a dynamic word in a
 * subcommand position reads as a close; a dynamic word standing in for `gh`
 * itself (`$X issue close`) is strict, so `$CMD $ARG` is not refused.
 * An unknown flag may take a value we cannot place, so it reads as a close
 * when the subcommand words still follow it.
 */
function ghWordsClose(rest: ShellWord[], lenient = true): boolean {
  let stage = 0;
  const followedBy = (from: number) => {
    const w = rest.slice(from).filter(x => !x.dynamic).map(x => x.value);
    const at = stage === 0 ? w.indexOf("issue") : -1;
    return stage === 0 ? at >= 0 && w.indexOf("close", at + 1) >= 0 : w.includes("close");
  };
  for (let k = 0; k < rest.length; k++) {
    const w = rest[k];
    if (!w.dynamic && w.value.startsWith("-") && w.value !== "-") {
      if (w.value === "-R" || w.value === "--repo") k++;
      else if (!w.value.includes("=") && followedBy(k + 1)) return true;
      continue;
    }
    if (w.dynamic) return lenient;
    if (stage === 0) {
      if (w.value !== "issue") return false;
      stage = 1;
    } else {
      return w.value === "close";
    }
  }
  return false;
}

/**
 * Index of the word that runs `issue close`, else -1: a `gh` word, a dynamic
 * word that could be one (`$X issue close`), or a segment that opens with the
 * two words, which is what a command substitution standing for `gh` leaves
 * (`$(which gh) issue close`, split at the substitution).
 */
function ghCloseAt(seg: ShellSegment): number {
  if (ghWordsClose(seg.words, false)) return 0;
  for (let i = 0; i < seg.words.length; i++) {
    const w = seg.words[i];
    if (isGhWord(w) ? ghWordsClose(seg.words.slice(i + 1)) : w.dynamic && ghWordsClose(seg.words.slice(i + 1), false)) return i;
  }
  return -1;
}

const WRAPPERS = new Set(["env", "command", "sudo", "xargs", "time", "nohup", "exec", "!", "if", "then", "else", "elif", "do", "while", "until", "{", "}", "timeout", "nice", "watch", "builtin"]);
const isAssignment = (v: string) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(v);

/** The bodies of `$(..)` and backtick substitutions written inside a quoted word. */
function substitutionBodies(v: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < v.length; i++) {
    if (v[i] === "$" && v[i + 1] === "(") {
      let depth = 1;
      let j = i + 2;
      for (; j < v.length && depth > 0; j++) {
        if (v[j] === "(") depth++;
        else if (v[j] === ")") depth--;
      }
      out.push(v.slice(i + 2, depth === 0 ? j - 1 : j));
      i = j - 1;
    } else if (v[i] === "`") {
      const end = v.indexOf("`", i + 1);
      out.push(v.slice(i + 1, end < 0 ? v.length : end));
      if (end < 0) break;
      i = end;
    }
  }
  return out;
}

/** How many issue closes `text`, read as a command of its own, holds. */
function textCloseCount(text: string, depth: number): number {
  if (depth >= MAX_NESTED_WORD_DEPTH) return CLOSE_INVOCATION.test(text) ? 1 : 0;
  const inner = splitShellSegments(text);
  if (!inner) return CLOSE_INVOCATION.test(text) ? 1 : 0;
  return inner.reduce((n, s) => n + segmentCloseCount(s, depth + 1), 0);
}

/**
 * `gh issue close` spelled with punctuation between the words (`!gh issue close`
 * in a git alias, a python list `['gh','issue','close']`): split on anything
 * that is not part of a word and read the pieces as the words of a command.
 */
function looseCloses(text: string): boolean {
  const tokens: ShellWord[] = text.split(/[^A-Za-z0-9_./-]+/).filter(Boolean).map(value => ({ value, dynamic: false }));
  return tokens.some((t, i) => isGhWord(t) && ghWordsClose(tokens.slice(i + 1)));
}

function segmentCloseCount(seg: ShellSegment, depth = 0): number {
  if (OP_CLOSE.test(seg.raw)) return 1;
  if (ghCloseAt(seg) >= 0) return 1;
  // Only a `gh` in command position runs its arguments as prose; after
  // `echo gh` or `X=/bin/gh` a later argument can still be a command.
  // `gh codespace/alias/extension` run their arguments as commands, so those
  // read as no gh at all.
  let ghCommand = false;
  let prefixOnly = true;
  let prevFlag = false;
  let sawWrapper = false;
  for (let i = 0; i < seg.words.length; i++) {
    const w = seg.words[i];
    if (isGhWord(w) && prefixOnly) {
      // Any such word after `gh` counts: a flag's value may sit before it
      // (`gh -R a/b codespace ssh -- '...'`).
      ghCommand = !seg.words.slice(i + 1).some(x => !x.dynamic && ["codespace", "cs", "alias", "extension", "ext"].includes(x.value));
      break;
    }
    // A wrapper's flag takes a value (`timeout 30`, `xargs -n 1`, `sudo -u bob`).
    const isValue = prevFlag && sawWrapper && !/\s/.test(w.value);
    if (!(isAssignment(w.value) || WRAPPERS.has(w.value) || w.value.startsWith("-") || isValue)) prefixOnly = false;
    if (WRAPPERS.has(w.value)) sawWrapper = true;
    prevFlag = w.value.startsWith("-") || w.value === "timeout" || w.value === "nice";
  }
  let count = 0;
  for (const w of seg.words) {
    // A substitution written inside a quoted argument runs whatever `gh` is.
    if (w.dynamic) for (const b of substitutionBodies(w.value)) count += textCloseCount(b, depth);
    if (ghCommand || !/\s/.test(w.value)) continue;
    // A multi-word argument of some other command (`bash -c "..."`).
    const n = textCloseCount(w.value, depth);
    count += n || (looseCloses(w.value) ? 1 : 0);
  }
  return count;
}

/**
 * One entry per issue close, as the shell words the caller's regexes then
 * read (quotes removed, so `gh "issue" "close" 23` still yields its number).
 * A close that quotes ANOTHER close in an argument (`--comment "done; <close>"`)
 * counts twice: that stays the refusal #140 pinned, and cannot touch a
 * non-closing command, which is never expanded. null = unparseable, so the
 * caller uses the substring path.
 */
function closingSegments(command: string): string[] | null {
  const parsed = splitShellSegments(command);
  if (!parsed) return null;
  const out: string[] = [];
  for (const seg of parsed) {
    const count = segmentCloseCount(seg);
    if (count === 0) continue;
    const at = ghCloseAt(seg);
    // The regexes that read the repository and the number run over this text,
    // so a flag value that only carries prose must not reach them: the value
    // after -c/--comment/-r/--reason, and any argument holding whitespace
    // (`--comment "--repo a/b"`, `--comment "close 2"`) are kept but lose their `--repo`, `-R` and `close` words.
    let skip = false;
    const text = seg.words
      .map((w, i) => {
        if (at < 0 || i <= at || OP_CLOSE.test(seg.raw)) return w.value;
        const prose = skip || /\s/.test(w.value) || /^--(?:comment|reason)=/.test(w.value);
        skip = !skip && /^(?:-c|-r|--comment|--reason)$/.test(w.value);
        return prose ? w.value.replace(/--repo|-R\b/g, "_").replace(/\bclose\b/g, "_") : w.value;
      })
      .join(" ");
    for (let k = 0; k < Math.max(1, count); k++) out.push(text);
    // Only a close the `gh` word itself makes quotes another one; a
    // `bash -c "<close>"` is counted from its argument above.
    for (const w of at < 0 ? [] : seg.words.slice(at + 1)) {
      // Only an argument holding a separator can carry a second command, and
      // only then does it count: #140 pins `--comment "done; <close>"` as
      // refused and `--comment "supersedes <close>"` as one close.
      if (!/[;|&\n]/.test(w.value)) continue;
      if (w.value.split(/[;|&\n]+/).some(s => CLOSE_INVOCATION.test(s))) out.push(text);
    }
  }
  return out;
}

export function parseCloseTarget(command: string, env: NodeJS.ProcessEnv = process.env): CloseTarget {
  // Detection requires NOTHING after `close`. A version demanded
  // `close\s+(\d+)`, so `gh issue close --repo a/b 23` — flag first, number
  // last, which gh accepts — matched nothing and the guard stepped aside. A
  // detector that can under-match is a bypass. It reads shell words (#4105,
  // above) and falls back to the loose substring test when it cannot.
  const wordClosing = closingSegments(command);
  if (wordClosing ? wordClosing.length === 0 : !CLOSE_INVOCATION.test(command)) return { kind: "none" };

  const ambiguous = (reason: string): CloseTarget => ({ kind: "ambiguous", reason });

  // Indirection that cannot be resolved from the source text. `gh` acts on
  // the expanded command; we only ever see what was typed.
  if (/\$\(|`|\$\{/.test(command)) return ambiguous("a command substitution makes the target unreadable — run the close on its own");
  if (/\beval\b/.test(command)) return ambiguous("an eval makes the target unreadable — run the close on its own");

  // Split on separators rather than rejecting them outright, so an ordinary
  // `cd somewhere && gh issue close 23 --repo a/b` still gets vetted. Exactly
  // one segment may be closing an issue: two let the issue number from one be
  // paired with the repository from the other, which is the bypass that
  // prompted all of this.
  const closing = wordClosing ?? command.split(/[;|&\n]+/).filter(s => CLOSE_INVOCATION.test(s));
  if (closing.length !== 1) {
    return ambiguous(`${closing.length} issue closes in one command — run them separately so each can be checked`);
  }
  const segment = closing[0];

  // The github-op form is parsed on its own terms rather than squeezed
  // through the gh rules below. Its grammar is strictly `--flag value`, with
  // no positional issue number and no URL form, so none of the ambiguity the
  // gh path has to reason about exists here — and reusing those rules would
  // have been a fourth parser differential waiting to happen.
  if (OP_CLOSE.test(segment)) {
    // No GH_REPO fallback: scripts/github-op.ts requires --repo and does not
    // read the environment, so inheriting one here would vet a repository the
    // command is not going to touch.
    const repo = parseRepoSlug(segment, {} as NodeJS.ProcessEnv);
    if (!repo) {
      return ambiguous("github-op needs a literal --repo owner/name so the close can be checked");
    }
    // Last wins, matching the script's own flag parsing, where a repeated
    // flag overwrites the earlier value.
    const issues = [...segment.matchAll(/--issue[\s=]+['"]?([^\s'"]+)/g)];
    const last = issues.length ? issues[issues.length - 1][1] : undefined;
    if (!last || !/^\d+$/.test(last)) {
      return ambiguous("the --issue value is not a literal number — pass it literally so it can be checked");
    }
    return { kind: "one", issue: last, repo };
  }

  // An inline or exported GH_REPO is honoured by gh and invisible to the
  // regex below, which matches only --repo/-R. Measured: with the session's
  // GH_REPO set to this repo, `GH_REPO=unprotected/x gh issue close 23`
  // resolved to this repo while gh would have closed it in unprotected/x.
  // Reading the assignment properly means tracking shell variable scope, so
  // refuse instead — the operator can pass --repo.
  //
  // Tested against the WHOLE command, not the closing segment. The first
  // version checked the segment and so caught the inline-prefix form while
  // missing the natural one: `export GH_REPO=unprotected/x && gh issue close
  // 23` splits on `&&`, and the closing segment contains no assignment at
  // all. A control that only covers the awkward spelling is not a control.
  //
  // Only when the close names no repository of its own. An explicit
  // --repo/-R beats GH_REPO in gh too, so there is no differential left to
  // refuse, and refusing anyway would block an ordinary command that happens
  // to set the variable for an earlier step. Deliberately NOT parseRepoSlug's
  // env-aware form — the environment is exactly what is in question here.
  if (/\bGH_REPO=/.test(command) && !parseRepoSlug(segment, {} as NodeJS.ProcessEnv)) {
    return ambiguous("GH_REPO is being set inside the command, which the guard cannot follow — pass --repo owner/name instead");
  }

  // A URL carries its own owner/name, which overrides --repo. If both are
  // present and disagree, we cannot tell which gh will use.
  //
  // It counts only when it IS the thing being closed. Matching it anywhere in
  // the segment meant a URL in a `--comment` body took over the whole target:
  //
  //   gh issue close 99 --comment "see https://github.com/unprotected/x/issues/1"
  //   => { issue: '1', repo: 'unprotected/x' }
  //
  // The guard then read #1's labels in a repository nobody named while gh
  // closed #99 here, and an unlabelled decoy was enough to permit the close
  // of a protected issue. It needed no attacker: an ordinary dedup close
  // links the duplicate. The `direct` branch below already says the
  // positional number "is unambiguous even when other digits appear in a
  // comment body" — the intent was written down and the match order defeated
  // it.
  //
  // A stray URL is refused rather than ignored. Ignoring handles the comment
  // case but not `gh issue close --repo a/b https://github.com/c/d/issues/5`,
  // where the URL is the real target, is not positional because a flag comes
  // first, and the number heuristic would then pair issue 5 with repo a/b.
  const flagRepo = parseRepoSlug(segment, env);
  const positional = segment.match(/\bclose\b\s+['"]?([^\s'"]+)/)?.[1];
  const positionalUrl = positional ? positional.match(ISSUE_URL) : null;
  if (positionalUrl) {
    const urlRepo = `${positionalUrl[1]}/${positionalUrl[2]}`;
    if (flagRepo && flagRepo !== urlRepo) {
      return ambiguous("the issue URL and --repo name different repositories — pass one of them");
    }
    return { kind: "one", issue: positionalUrl[3], repo: urlRepo };
  }
  if (ISSUE_URL.test(segment)) {
    return ambiguous("an issue URL appears but is not the issue being closed — pass the issue number right after `close`, or the URL as the only argument");
  }

  // A flag is present but its value is not a literal slug (`--repo "$REPO"`).
  // Defaulting here would vet an entirely different repository.
  if (/(?:--repo|-R)[\s=]/.test(segment) && !flagRepo) {
    return ambiguous("the --repo value is not a literal owner/name — pass it literally so it can be checked");
  }

  // Prefer the number immediately after `close`, which is the ordinary form
  // and is unambiguous even when other digits appear in a comment body.
  const direct = segment.match(/\bclose\b\s+['"]?#?(\d+)\b/);
  if (direct) return { kind: "one", issue: direct[1], repo: flagRepo };

  // Otherwise gh is taking the number from somewhere later in the line. Only
  // act when exactly one candidate exists; guessing between several is how
  // the wrong issue gets vetted.
  const after = segment.slice(segment.search(/\bclose\b/));
  const numbers = [...new Set((after.match(/(?<![\w/.-])#?(\d+)\b/g) || []).map(n => n.replace("#", "")))];
  if (numbers.length === 1) return { kind: "one", issue: numbers[0], repo: flagRepo };
  return ambiguous(
    numbers.length === 0
      ? "no issue number could be read from the command — pass it directly after `close`"
      : `several numbers could be the issue (${numbers.join(", ")}) — put the issue number directly after \`close\``,
  );
}

export function parseRepoSlug(command: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  // Global, and keep the last — `gh` lets a later flag override an earlier one.
  const matches = [...command.matchAll(/(?:--repo|-R)[\s=]+['"]?([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+)/g)];
  const explicit = matches.length ? matches[matches.length - 1][1] : undefined;
  // `gh` falls back to GH_REPO when no flag is given.
  const slug = explicit ?? env.GH_REPO?.trim();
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
