/**
 * top-level-cd.ts — the decision behind TopLevelCdGuard (#992)
 *
 * Two questions, one decider each, over ONE parse (`splitTopLevel`):
 *
 * - does this Bash command move the SESSION's working directory?
 *   `topLevelCdRefusal` — the only binding that answers it;
 * - if it does, can it run in a subshell instead (#3039)?
 *   `topLevelCdRewrite`, asked only after a refusal, and `cdRewriteOutput`,
 *   the one place the rewrite's permission decision is made.
 *
 * One binding per question means one thing to mutate and one thing for a
 * later caller to reuse — the grader, a conformity check, a transcript
 * audit. A second copy of either anywhere would survive any mutation of
 * this one and both would read as covered
 * (`.claude/rules/checks-must-be-able-to-fail.md`, fourth shape).
 *
 * ## Why the question is "top level" and not "anywhere"
 *
 * A Bash tool call runs in a shell whose cwd PERSISTS between calls, and the
 * agent runtime resolves `isolation: 'worktree'` against that directory. So a
 * `cd` at the top level of one call can kill a peer agent's worktree creation
 * hours later, and the failure names the session's directory rather than the
 * command that moved it. A `cd` inside a subshell, a command substitution or
 * a child interpreter cannot do that: the child exits and the parent's cwd is
 * untouched.
 *
 * ## The direction this is allowed to be wrong in
 *
 * Toward REFUSAL. A false refusal costs one retyped command and teaches the
 * habit; a false allow costs another agent half a day. Three forms are
 * refused that bash would in fact fork — a pipeline element, a backgrounded
 * command, and `exec cd` — because distinguishing them needs the shell's own
 * semantics and the saving is one retype.
 *
 * An input this cannot READ is refused for the same reason and said out loud:
 * a command that is absent, or not a string, has not been examined and found
 * clean. See `unreadableMessage`, and the `|| ''` it replaced.
 *
 * ## KNOWN FALSE REFUSALS — the direction this is allowed to be wrong in
 *
 * A `#` comment is not parsed. `ls # cd /tmp` is allowed because `ls` is the
 * segment's first token, but a comment carrying a separator —
 * `make # fails; cd /x is not the fix` — splits and the tail reads as a
 * top-level `cd`. Both forms are asserted in `test/top-level-cd.test.ts`.
 *
 * Stripping comments would fix it and was deliberately not done: a `#` inside
 * `$(…)` on one line comments out the closing paren, so a stripper unbalances
 * the depth counter and a later top-level `cd` falls INSIDE the unclosed
 * subshell and is allowed. That trades a rare false refusal for a new
 * false-allow path, which is the wrong direction.
 *
 * ## WHAT THIS DOES NOT COVER
 *
 * Every form below moves the session and is NOT refused. They are asserted as
 * cases in `test/top-level-cd.test.ts` under AC-10, not merely listed here, so
 * a later widening that closes one goes red rather than silently changing the
 * behaviour of every session on the machine.
 *
 * - `eval "cd /x"` — the command is a string until the shell expands it.
 * - `CMD=cd; $CMD /x` — a command built from a variable. The hook has no
 *   access to shell state and cannot know what `$CMD` holds.
 * - A heredoc body sourced into the current shell (`source /dev/stdin <<EOF`).
 *   Heredoc bodies are stripped before the scan because they are data in
 *   every other case, and `cat <<EOF` carrying the word `cd` was a real false
 *   positive in the sibling guard (BashToolGuard, retired by #2939).
 * - A function defined and called in one command: `goto() { cd "$1"; }; goto /x`.
 * - A zsh function or alias from the user's rc — the token is not `cd` and
 *   nothing in the command says what it expands to.
 * - A sourced script that cds: `. ./setup.sh`, `source ./setup.sh`.
 * - A `trap 'cd /x' EXIT` body, which is quoted now and run later.
 *
 * Closing any of these needs a real shell parser plus the shell's runtime
 * state. This is a habit-former, not a sandbox.
 *
 * Issue: #992
 */

export interface CdRefusal {
  /** The top-level segment that moves the shell, trimmed. */
  segment: string;
  /** What the caller is told, naming the alternatives. */
  message: string;
}

/**
 * THE refusal exit, declared once.
 *
 * `hooks/TopLevelCdGuard.hook.ts` emits this as its `decision` and has no
 * literal of its own, so there is exactly one site to mutate and a case that
 * observes a refusal can be proved to have observed THIS one
 * (`.claude/rules/checks-must-be-able-to-fail.md`, *For a script whose job is
 * to exit non-zero*). A second inlined `'block'` anywhere in the hook would
 * survive the mutation and the case would go green having witnessed nothing —
 * `test/top-level-cd.test.ts` asserts the literal appears exactly once.
 */
export const CD_GUARD_DECISION = 'block';

/** Builtins that move the shell's own working directory. */
const SHELL_MOVERS = new Set(['cd', 'pushd', 'popd']);

/**
 * Wrappers that delegate to the real command. `command cd /x` and
 * `builtin cd /x` both run the builtin. `exec`, `time` and `nohup` are here
 * for the refusal direction: they would not in fact move the parent, and
 * refusing them costs one retype.
 */
const PREFIXES = new Set(['command', 'builtin', 'exec', 'time', 'nohup']);

/**
 * Shell keywords that can be immediately followed by a command which runs in
 * the CURRENT shell. `{ … }` is a group, not a subshell — it is in this list
 * deliberately, and `(` is deliberately not.
 */
const LEADING_KEYWORDS = new Set([
  'if', 'then', 'elif', 'else', 'fi',
  'while', 'until', 'do', 'done',
  '{', '}', '!',
]);

/** An inline `VAR=value` assignment preceding the command. */
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

/**
 * A heredoc opener (`<<EOF`, `<<-'EOF'`) starting at `i`, or null. `<<<` is a
 * HERESTRING and never an opener: read as one it invents a delimiter and drops
 * every later line, a top-level `cd` included (#3048; the same fix as #1184 in
 * the sibling guard). The caller decides whether `i` is somewhere an opener can
 * be — outside quotes and outside `$(( … ))` — because only the scan knows.
 * The gap after `<<` is spaces and tabs only: `\s` would cross a newline and
 * take the next line for the delimiter.
 */
const HEREDOC_OPENER =
  /<<(-?)[ \t]*(?:'([^'\n]*)'|"([^"\n]*)"|\\?([^\s;&|<>()'"`$\\]+))/y;

interface HeredocOpener {
  length: number;
  delim: string;
  allowIndent: boolean;
}

function heredocOpenerAt(command: string, i: number): HeredocOpener | null {
  if (command[i - 1] === '<' || command[i + 2] === '<') return null;
  HEREDOC_OPENER.lastIndex = i;
  const m = HEREDOC_OPENER.exec(command);
  if (!m) return null;
  // An unquoted delimiter runs to the next shell metacharacter, so `<<END-1`
  // is `END-1`, never `END` (#3051 review).
  return { length: m[0].length, delim: m[2] ?? m[3] ?? m[4], allowIndent: m[1] === '-' };
}

/**
 * Index just past the body and terminator of a heredoc whose body starts at
 * `from` (the first character after the opener line's newline). `from` when the
 * terminator never comes: nothing is skipped.
 */
function skipHeredocBody(command: string, from: number, h: HeredocOpener, state: { open: boolean }): number {
  let pos = from;
  let ended = false;
  while (pos < command.length) {
    let eol = command.indexOf('\n', pos);
    if (eol === -1) eol = command.length;
    const line = command.slice(pos, eol);
    pos = eol + 1;
    if ((h.allowIndent ? line.replace(/^\t+/, '') : line) === h.delim) { ended = true; break; }
  }
  // No terminator: either bash fails on this command, or the `<<` was a shift
  // (`$[ ]`, `declare -i`, `1<<3`) and the "body" is code. Either way the lines
  // are READ, not dropped, so the worst case is a refusal, never a hidden `cd`
  // (#3051 review: one rule instead of a special case per arithmetic context).
  if (!ended) { state.open = true; return from; }
  return Math.min(pos, command.length);
}

/**
 * Split a command into the segments that run in the CURRENT shell.
 *
 * Quote-, paren- and backtick-aware by necessity. A naive split tears quoted
 * strings apart (`git commit -m "cd into /x"` would yield a bogus `cd into
 * /x"` segment) and, worse, cannot tell `(cd /x && make)` from `cd /x &&
 * make` — which is the whole distinction this module exists for.
 *
 * Text inside `(` … `)`, `$(` … `)` and backticks is a child process, so no
 * split happens there and the enclosing segment keeps its own first token:
 * `(cd /x && make)` is one segment beginning `(cd`, which is not `cd`.
 *
 * Heredoc bodies are dropped here too, on the same scan (#3051). A heredoc
 * body is data, and the hook sees the raw command string, so `cat <<EOF > f …
 * cd /x … EOF` would otherwise read as a top-level `cd` on its own line. An
 * opener counts only outside quotes and outside `$(( … ))` / `(( … ))`, where
 * `<<` is a shift, not a redirection — a second regex over the raw text could
 * not tell the two apart and dropped every later line, a `cd` included.
 * Unlike the retired BashToolGuard parse the body goes even when the feeding
 * command is a shell interpreter, because `bash <<EOF` runs it in a CHILD. The
 * one form that can move the session — `source /dev/stdin <<EOF` — is a
 * declared gap.
 *
 * This was deliberately NOT `splitSegments` from the retired BashToolGuard
 * parse (#2939). That one answered a question where depth is irrelevant — a
 * `cat` reading a file reads it in a subshell too — so it tracked quotes and
 * nothing else.
 */
function topLevelSegments(command: string): string[] {
  return splitTopLevel(command).segments;
}

/**
 * The same split, plus what #3039's rewrite needs to know: which separator
 * ended each segment, and whether every quote, paren and backtick closed. A
 * rewrite of text whose structure was not fully read is not attempted.
 */
export interface TopLevelSplit {
  segments: string[];
  separators: string[];
  balanced: boolean;
  /** The text swallowed by a quote or backtick that never closed, else ''. */
  openTail: string;
}

/**
 * Whether the command so far is one whose arguments are ARITHMETIC, where `<<`
 * is a shift: `let`, or `declare`/`typeset`/`local` with `-i`, after any
 * leading keyword (`do let x=1<<3`).
 */
function arithmeticBuiltin(current: string): boolean {
  // Inside `$( … )`, `( … )` or backticks nothing splits `current`, so the
  // command that owns this `<<` starts after the last opener or separator.
  const cut = Math.max(...['(', '`', ';', '|', '&', '\n'].map((c) => current.lastIndexOf(c)));
  let t = current.slice(cut + 1).trimStart();
  for (;;) {
    const m = /^(\S+)\s+/.exec(t);
    if (!m || !LEADING_KEYWORDS.has(m[1])) break;
    t = t.slice(m[0].length);
  }
  return /^let\s/.test(t) || /^(declare|typeset|local)\s+(-\S*\s+)*-\S*i/.test(t);
}

export function splitTopLevel(command: string): TopLevelSplit {
  const segments: string[] = [];
  const separators: string[] = [];
  let current = '';
  let quote: "'" | '"' | null = null;
  let depth = 0;
  let underflow = false;
  let backtick = false;
  // One entry per open `(`: whether it belongs to an arithmetic `((`, and the
  // double quote a `$(` inside one suspended (restored by its `)`).
  const parens: Array<{ arith: boolean; outerQuote: '"' | null; bare?: boolean }> = [];
  let arithmetic = 0;
  let inner = 0; // plain `[` opened inside a `$[`
  let brackets = 0; // open `$[`, each also counted in `arithmetic`
  // Openers seen on this line; their bodies start after the next newline.
  let pending: HeredocOpener[] = [];
  // Set when a body never met its terminator, or an opener's line never ended.
  const heredoc = { open: false };
  let inComment = false;

  for (let i = 0; i < command.length; i++) {
    const ch = command[i];

    // A `#` comment runs to the raw newline and is data: no paren, quote,
    // heredoc opener or continuation inside it means anything (#4536 round 2).
    if (inComment) {
      if (ch !== '\n') { current += ch; continue; }
      inComment = false;
    }

    if (ch === '$' && command[i + 1] === '$' && !quote) {
      current += '$$'; // the PID: the second `$` never opens `$'...'`
      i++;
      continue;
    }

    if (ch === '$' && command[i + 1] === "'" && !quote) {
      // ANSI-C quoting: a backslash escapes the next character, `\'` included.
      let j = i + 2;
      while (j < command.length && command[j] !== "'") j += command[j] === '\\' ? 2 : 1;
      if (j >= command.length) { quote = "'"; current += command.slice(i); break; }
      current += command.slice(i, j + 1);
      i = j;
      continue;
    }

    if (ch === '$' && command[i + 1] === '[' && !quote) {
      // Legacy `$[ … ]` arithmetic: a `<<` inside is a shift.
      arithmetic++;
      brackets++;
      current += '$[';
      i++;
      continue;
    }

    if (brackets > 0 && !quote && ch === '[') inner++;
    if (ch === ']' && brackets > 0 && !quote) {
      if (inner > 0) inner--; // a subscript's own `]`, not the one closing `$[`
      else {
        arithmetic--;
        brackets--;
      }
    }

    if (ch === '<' && !quote && arithmetic === 0 && !arithmeticBuiltin(current)) {
      const opener = heredocOpenerAt(command, i);
      if (opener) {
        pending.push(opener);
        i += opener.length - 1; // the opener itself is not part of any segment
        continue;
      }
    }

    if (quote === '"' && ch === '$' && command[i + 1] === '(') {
      // `"$(cat <<EOF … EOF)"`: a command substitution is a fresh context, so
      // quotes inside it do not pair with the outer one and a heredoc opener in
      // it counts. Without this the body's stray `"` flips the quote state and
      // hides a later `cd` (#3051 review).
      parens.push({ arith: command[i + 2] === '(', outerQuote: '"' });
      if (command[i + 2] === '(') arithmetic++;
      depth++;
      quote = null;
      current += '$(';
      i++;
      continue;
    }

    if (ch === '\\' && command[i + 1] === '\n' && quote !== "'") {
      i++; // a backslash-newline continuation is removed by the shell, in double quotes too
      continue;
    }
    if (ch === '#' && !quote && !inComment && (current === '' || /\s$/.test(current))) inComment = true;

    if (quote) {
      current += ch;
      if (ch === '\\' && quote === '"' && i + 1 < command.length) current += command[++i];
      else if (ch === quote) quote = null;
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }

    if (ch === '\\' && i + 1 < command.length) {
      current += ch + command[++i];
      continue;
    }

    if (ch === '`') {
      backtick = !backtick;
      current += ch;
      continue;
    }

    if (ch === '(') {
      // `$((` and an adjacent `((` open arithmetic; so does the paren inside one.
      const arith =
        (command[i + 1] === '(' && command[i - 1] !== '(') ||
        (command[i - 1] === '(' && parens[parens.length - 1]?.arith === true);
      parens.push({ arith, outerQuote: null, bare: !arith && depth === 0 && !backtick && (current.trim() === '' || /(^|\s)in$/.test(current.trimEnd())) });
      if (arith) arithmetic++;
      depth++;
    } else if (ch === ')') {
      if (depth === 0) {
        // A `)` with nothing open closes a `case` arm: what follows it is a
        // fresh command, so it is a split point (`a) cd /x` must see `cd`).
        underflow = true;
        segments.push(current);
        separators.push(')');
        current = '';
        continue;
      }
      const closed = parens.pop();
      if (closed?.arith) arithmetic--;
      if (closed?.outerQuote) quote = closed.outerQuote;
      depth = Math.max(0, depth - 1);
      if (closed?.bare && depth === 0 && !backtick) {
        // `(a) cd /x`: a bare group at a command start that a word follows is a
        // `case` pattern, not a subshell (that would be a syntax error), so what
        // follows is a fresh command.
        const next = command.slice(i + 1).match(/^[ \t]*([^\s|&;<>)#])/);
        if (next) {
          underflow = true;
          current += ch;
          segments.push(current);
          separators.push(')');
          current = '';
          continue;
        }
      }
    }

    if (ch === '\n' && pending.length > 0) {
      // The body is data: keep the newline that ends the opener line (as the
      // separator it is), then jump past the body and each terminator.
      let next = i + 1;
      for (const h of pending) next = skipHeredocBody(command, next, h, heredoc);
      pending = [];
      if (depth === 0 && !backtick) {
        segments.push(current);
        separators.push('\n');
        current = '';
      } else current += ch;
      i = next - 1;
      continue;
    }

    if (depth === 0 && !backtick && (ch === '|' || ch === '&' || ch === ';' || ch === '\n')) {
      let separator = ch;
      if (ch === '|' || ch === '&') {
        // consume || and &&, also when a continuation sits between the two characters
        let j = i + 1;
        while (command[j] === '\\' && command[j + 1] === '\n') j += 2;
        if (command[j] === ch) { i = j; separator += ch; }
      }
      segments.push(current);
      separators.push(separator);
      current = '';
      continue;
    }

    current += ch;
  }

  segments.push(current);
  return { segments, separators, openTail: quote !== null || backtick ? current : '', balanced: quote === null && !backtick && depth === 0 && !underflow && !heredoc.open && pending.length === 0 };
}

/**
 * Resolve a token to the command name it invokes: quotes off, escapes off,
 * directory off. `'cd'`, `\cd` and `/usr/bin/cd` all resolve to `cd`.
 */
function commandName(token: string): string {
  let t = token;
  // The shell drops every quote and backslash in a word: `"c"d`, `r""m` and `\cd` are cd, rm, cd.
  t = t.replace(/["'\\]/g, '');
  return t.split('/').pop() || t;
}

/** Drop leading keywords, wrapper prefixes and inline assignments. */
function firstCommandName(segment: string): string | null {
  const tokens = segment.trim().split(/\s+/).filter(Boolean);
  for (const raw of tokens) {
    if (ASSIGNMENT.test(raw)) continue;
    const name = commandName(raw);
    if (LEADING_KEYWORDS.has(name) || PREFIXES.has(name)) continue;
    return name;
  }
  return null;
}

/**
 * Wrappers whose next word is the command they run (#3044), each with the
 * options that take a separate argument (`sudo -u root rm`, `env -u X rm`).
 */
const COMMAND_WRAPPERS = new Map<string, Set<string>>([
  ...[...PREFIXES].map((n): [string, Set<string>] => [n, new Set()]),
  ['sudo', new Set(['--user', '--group', '--host', '--prompt', '--chdir', '-u', '-g', '-h', '-p', '-C', '-U', '-r', '-t', '-T', '-D'])],
  ['env', new Set(['--unset', '--chdir', '--split-string', '-u', '-C', '-S'])],
  ['xargs', new Set(['-I', '-n', '-P', '-L', '-s', '-d', '-E', '-a'])],
]);

/** Split on whitespace outside quotes, keeping each token's quotes. */
function shellWords(text: string): string[] {
  text = text.replace(/\\\n/g, ' '); // a backslash-newline continuation is a space
  const words: string[] = [];
  let cur = '';
  let quote: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      cur += ch;
      if (ch === '\\' && quote === '"' && i + 1 < text.length) cur += text[++i];
      else if (ch === quote) quote = null;
    } else if (ch === "'" || ch === '"') { quote = ch; cur += ch; }
    else if (ch === '\\' && i + 1 < text.length) cur += ch + text[++i];
    else if (/\s/.test(ch)) { if (cur) words.push(cur); cur = ''; }
    else cur += ch;
  }
  if (cur) words.push(cur);
  return words;
}

/** The text of every `$(...)` and backtick substitution outside single quotes. */
function substitutionsIn(text: string): string[] {
  // Blank single-quoted text only outside double quotes: the apostrophe in
  // "don't $(rm z) it's" is not a quote.
  let bare = '';
  let dq = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\\' && i + 1 < text.length) { bare += ch + text[++i]; continue; }
    if (ch === '"') dq = !dq;
    if (ch === "'" && !dq) {
      const end = text.indexOf("'", i + 1);
      if (end > 0) { bare += "''"; i = end; continue; }
    }
    bare += ch;
  }
  return [
    ...[...bare.matchAll(/\$\(([^()]*)\)/g)].map((m) => m[1]),
    ...[...bare.matchAll(/`([^`]*)`/g)].map((m) => m[1]),
  ];
}

/** The body of a leading `( … )` group, found by depth and quote tracking; a redirection after it is dropped. */
function parenGroupBody(text: string): string {
  const open = /^\(+/.exec(text)![0].length;
  let depth = open;
  let quote: string | null = null;
  for (let i = open; i < text.length; i++) {
    const ch = text[i];
    if (quote) { if (ch === '\\' && quote === '"') i++; else if (ch === quote) quote = null; continue; }
    if (ch === "'" || ch === '"') quote = ch;
    else if (ch === '\\') i++;
    else if (ch === '(') depth++;
    else if (ch === ')' && --depth === 0) return text.slice(open, i);
  }
  return text.slice(open).replace(/\)+$/, '');
}

/** Drop `#` comments (at a word start, outside quotes) so an apostrophe in one opens no quote. */
function stripComments(text: string): string {
  let out = '';
  let quote: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) { out += ch; if (ch === '\\' && quote === '"') out += text[++i] ?? ''; else if (ch === quote) quote = null; continue; }
    if (ch === "'" || ch === '"') { quote = ch; out += ch; continue; }
    if (ch === '\\') { out += ch + (text[++i] ?? ''); continue; }
    if (ch === '#' && (out === '' || /\s$/.test(out))) { while (i + 1 < text.length && text[i + 1] !== '\n') i++; continue; }
    out += ch;
  }
  return out;
}

/**
 * The command words of every top-level segment of a command, for a caller that
 * asks "was command X run?" (#3044). Each entry is one segment's words with
 * wrappers (`sudo`, `command`, `env`, `xargs`), inline assignments and shell
 * keywords dropped, and the first word reduced to its name (`/bin/rm` is `rm`).
 *
 * Uses the splitter above, so a quoted argument is never a command word:
 * `grep "rm" lib/` yields `[['grep', '"rm"', 'lib/']]`. Read through, because
 * each runs its command: a parenthesised group, a `$(...)` or backtick
 * substitution, and the command after `find -exec`. `command -v rm` only
 * looks `rm` up and yields nothing.
 */
export function commandWordSegments(command: string): string[][] {
  const out: string[][] = [];
  const body = stripComments(command);
  for (const segment of topLevelSegments(body)) {
    const text = segment.trim();
    for (const inner of substitutionsIn(text)) out.push(...commandWordSegments(inner));
    if (text.startsWith('(')) {
      out.push(...commandWordSegments(parenGroupBody(text)));
      continue;
    }
    const tokens = shellWords(text);
    let i = 0;
    let wrapperArgFlags: Set<string> | null = null;
    let wrapperName = '';
    let lookupOnly = false;
    for (; i < tokens.length; i++) {
      const raw = tokens[i];
      if (ASSIGNMENT.test(raw)) continue;
      const name = commandName(raw);
      if (LEADING_KEYWORDS.has(name)) continue;
      const wrapper = COMMAND_WRAPPERS.get(name);
      if (wrapper) { wrapperArgFlags = wrapper; wrapperName = name; continue; }
      if (wrapperArgFlags && raw.startsWith('-')) {
        if (wrapperName === 'command' && (raw === '-v' || raw === '-V')) lookupOnly = true;
        if (wrapperArgFlags.has(raw)) i++;
        continue;
      }
      break;
    }
    if (lookupOnly) continue;
    if (i >= tokens.length) {
      // The wrapper's last option swallowed the rest: \`env -S 'make rebuild'\` runs that string.
      if (wrapperName === 'env') {
        for (let k = 0; k < tokens.length; k++) {
          const t = tokens[k];
          const attached = /^(?:-S|--split-string=)(.+)$/.exec(t);
          const str = attached ? attached[1] : t === '-S' || t === '--split-string' ? tokens[k + 1] : undefined;
          if (str !== undefined) out.push(...commandWordSegments(str.replace(/^(["'])(.*)\1$/, '$2')));
        }
      }
      continue;
    }
    const words = [commandName(tokens[i]), ...tokens.slice(i + 1)];
    out.push(words);
    if (words[0] === 'find') {
      // Every -exec/-ok runs its command, not only the first.
      for (let at = 0; at < words.length; at++) {
        if (!/^-(exec|execdir|ok|okdir)$/.test(words[at])) continue;
        const rest = words.slice(at + 1);
        const end = rest.findIndex((w) => w === ';' || w === '\\;' || w === '+');
        out.push(...commandWordSegments((end >= 0 ? rest.slice(0, end) : rest).join(' ')));
      }
    }
  }
  return out;
}

/**
 * The refusal text. It names `git -C <path>` and the subshell form, because a
 * refusal that does not say what to do instead gets worked around rather than
 * obeyed — which is how this started as prose and ended as a hook.
 */
function refusalMessage(segment: string): string {
  return [
    '#992: refusing a top-level `cd`.',
    '',
    `Offending segment: ${segment}`,
    '',
    'A top-level `cd` moves the SESSION\'s working directory, not just this',
    'command\'s. Worktree isolation resolves against that directory, so a peer',
    'agent\'s worktree creation dies hours later with no error naming the cause.',
    '',
    'Use one of these instead:',
    '  git -C <path> <subcommand>       — for anything git, always',
    '  (cd <path> && <command>)         — a subshell; the session does not move',
    '  bun --cwd <path> <args>          — bun',
    '  make -C <path> / npm --prefix <path>',
    '',
    'If the session really must move, that is a deliberate decision — say so',
    'out loud rather than reaching for `cd` by reflex.',
  ].join('\n');
}

/**
 * What the caller is told when the command could not be read at all.
 *
 * A Bash tool call always carries a command string. If one arrives without
 * one, the guard has not examined a command and found it clean — it has
 * examined nothing, and `0`, `{}`, `null` and silence are indistinguishable
 * from success (`.claude/rules/config-access.md`). The previous shape here
 * was `payload.tool_input?.command || ''`, which is that defect exactly: an
 * absent command became an empty one and the guard passed over it.
 */
function unreadableMessage(command: unknown): string {
  return [
    '#992: refusing a Bash command this guard could not read.',
    '',
    `Received: ${typeof command} ${JSON.stringify(command) ?? String(command)}`,
    '',
    'This is UNMEASURED, not clean. The guard refuses a top-level `cd`, and it',
    'cannot tell whether this command carries one, so it refuses rather than',
    'reporting a pass it did not earn.',
    '',
    'Re-send the call with a command string. If a Bash call legitimately has',
    'no command, that is a bug in the caller, not in this guard.',
  ].join('\n');
}

/**
 * Does this command move the session's working directory at the top level?
 *
 * Returns the refusal, or null when the command is clean. THE one decider:
 * every caller — the hook, any future grader — asks this and nothing else.
 *
 * Takes `unknown` deliberately. The hook's input is JSON off a pipe, so the
 * command's type is an assumption until it is checked, and the check belongs
 * with the decision rather than at the call site where a `|| ''` is one
 * keystroke away.
 */
export function topLevelCdRefusal(command: unknown): CdRefusal | null {
  if (typeof command !== 'string' || command.trim() === '') {
    return { segment: '<unreadable>', message: unreadableMessage(command) };
  }

  // A quote that never closes swallows everything after it, a `cd` included —
  // so either bash fails on this command or the scanner misread a quote. The
  // swallowed text is checked as one more segment instead of being hidden
  // (#3051 review): the decider reads the scan's own "I lost track" signal.
  const { segments, openTail } = splitTopLevel(command);
  if (openTail !== '') segments.push(...openTail.split(/[\n;&|(]+/));

  for (const segment of segments) {
    const name = firstCommandName(segment);
    if (name === null) continue;
    if (!SHELL_MOVERS.has(name)) continue;
    const trimmed = segment.trim();
    return { segment: trimmed, message: refusalMessage(trimmed) };
  }
  return null;
}

/**
 * #3039: the one shape that is RUN in a subshell instead of refused.
 *
 * `cd <dir> && <rest>` — a plain `cd` with exactly one directory as the first
 * top-level segment, ended by `&&`, with something after it. The whole
 * command becomes `(<command>\n)`: everything in it runs in a child, so no
 * `cd` anywhere in it can move the session. The newline before the paren is
 * deliberate — a trailing `#` comment or a heredoc terminator on the last
 * line would otherwise swallow it.
 *
 * #4536: `cd <dir>; <rest>` is the same shape with `;` for `&&`. The first
 * `;` is rewritten to `&&` (stricter than sent: a failed cd stops the first
 * command after it; later ones run as sent), then it runs as above. A newline
 * after the cd stays refused, as do `;;`, a comment or a backslash right after
 * the `;`, a continuation inside the head, any heredoc opener, and a `||` or
 * `&` anywhere after the cd (`&&` would bind it to the cd).
 *
 * Returns null for everything else, and the caller refuses exactly as #992
 * did: a bare `cd` (its only purpose is to move the session), `||` or a
 * newline after the cd, a cd that is not the head, `pushd`/`popd`, unbalanced quotes,
 * parens or backticks, and a trailing line continuation. The direction this
 * may be wrong in is the module's: toward refusal.
 */
export function topLevelCdRewrite(command: unknown): string | null {
  if (typeof command !== 'string' || /\\\s*$/.test(command)) return null;
  const { segments, separators, balanced } = splitTopLevel(command);
  if (!balanced || (separators[0] !== '&&' && separators[0] !== ';') || !REWRITABLE_HEAD.test(segments[0])) return null;
  if (segments.slice(1).join('').trim() === '') return null;
  if (separators[0] === ';') {
    // #4536: the first `;` becomes `&&`, so a failed cd stops the command
    // instead of running the rest in the session's directory. The head is a
    // verbatim prefix of the command (REWRITABLE_HEAD has no escapes), so the
    // separator sits at segments[0].length.
    const at = segments[0].length;
    if (command[at] !== ';') return null;
    // splitTopLevel drops a backslash-newline, so a continuation inside the head
    // (`cd "\<nl>x;"; pwd`) shortens segments[0] and `at` lands on a `;` inside the quotes.
    if (command.slice(0, at) !== segments[0]) return null;
    const head = command.slice(0, at).trimEnd();
    // A line continuation before the `;` (`cd d\<newline>;`) would lose its newline to the
    // trim and leave `d\ ` escaping the joining space: refuse, as before.
    if (head.endsWith('\\')) return null;
    const rest = command.slice(at + 1).replace(/^[ \t]+/, '');
    // `cd d;;ls` and `cd d; # c` would become a bash syntax error: refuse, as before.
    // A backslash first (`cd d;\<nl># c`, `cd d; \<nl>;ls`) hides the `#` or `;` behind a continuation.
    if (rest.startsWith(';') || rest.startsWith('#') || rest.startsWith('\\')) return null;
    // A heredoc opener whose delimiter HEREDOC_OPENER reads short (`<<E"O"F`) leaves the scan
    // skipping the wrong body and blind to a `||` after it: refuse any `<<` that is not `<<<`.
    if (/(?<!<)<<(?!<)/.test(rest)) return null;
    // `cd d;\nmake || x`: the `&&` would join the next line, and the scan below would stop
    // at that newline without seeing the `||` after it. A newline right after the `;` is refused.
    if (rest.startsWith('\n') || rest.startsWith('\r')) return null;
    // `cd d; x || y` would become `(cd d && x) || y`, so y would run when the cd
    // fails; `&` would background the cd. A newline after a trailing `&&`, `|` or `\`
    // continues the command, so no scan can tell where it ends: a `||` or `&` ANYWHERE
    // after the cd refuses the rewrite, as before.
    for (const sep of separators.slice(1)) {
      if (sep === '||' || sep === '&') return null;
    }
    return `(${head} && ${rest}\n)`;
  }
  return `(${command}\n)`;
}

/** `cd` and one directory: a bare word, or one quoted string. */
const REWRITABLE_HEAD = /^\s*cd\s+("[^"]*"|'[^']*'|[^\s;&|()<>`'"#]+)\s*$/;

/**
 * The only permission mode in which the rewrite carries an explicit "allow".
 *
 * "allow" skips the permission prompt (deny and ask rules still apply). Under
 * `bypassPermissions` the call would be approved anyway, so it widens
 * nothing. In every other mode an "allow" would approve ANY `cd X && <cmd>`
 * without a prompt, so the hook returns `updatedInput` alone and the rewritten
 * command goes through the normal flow — Claude Code evaluates permission
 * rules against the input the hook returns.
 *
 * Known limit, from the hooks docs: in `auto` mode a changed input with no
 * decision can be denied ("a hook changed this call's input after auto mode
 * reviewed it"), and if Claude repeats the call the `updatedInput` is dropped
 * and the original runs. There the guard degrades to what auto mode allows.
 */
export const CD_REWRITE_ALLOW_MODE = 'bypassPermissions';

/** The PreToolUse output for a rewrite. THE one place the decision is made. */
export function cdRewriteOutput(
  toolInput: Record<string, unknown> | undefined,
  rewritten: string,
  permissionMode: unknown,
  note = '',
): { hookSpecificOutput: Record<string, unknown> } {
  const hookSpecificOutput: Record<string, unknown> = {
    hookEventName: 'PreToolUse',
    // updatedInput REPLACES the input, so every field Claude sent is kept.
    updatedInput: { ...toolInput, command: rewritten },
    additionalContext:
      '#3039: a top-level `cd` was run in a subshell, `(cd <dir> && …)`, so the session\'s ' +
      'working directory did not move. The next command still runs from the original directory.' + note,
  };
  if (permissionMode === CD_REWRITE_ALLOW_MODE) hookSpecificOutput.permissionDecision = 'allow';
  return { hookSpecificOutput };
}

/**
 * How loudly the guard speaks: the WARN→data→FAIL ladder
 * `specs/harness-automation-matrix.md` prescribes (#992).
 *
 * ## Why a mode exists at all, with the number that decided it
 *
 * The parser is sound: **32.7% of 31,577 unique Bash commands** from this
 * machine's transcript store since 2026-10-14 would be refused, with **zero
 * false positives** — all three deliberate over-refusal classes clean, a
 * 20-command spread hand-read and all 20 genuine, and the 245 `cd`-carrying
 * commands it allows are subshells and heredoc bodies.
 *
 * The issue's original cost model was *"a false refusal costs one retyped
 * command"*. At that rate it costs **10,332 retyped commands**, and a hook
 * refusing a third of all Bash calls is the gets-disabled failure the issue
 * itself warns about two paragraphs below its own recommendation. The
 * premise was corrected on the issue; this is the code catching up to the
 * correction.
 *
 * So `cd` is not an occasional lapse, it is the dominant navigation idiom,
 * and most instances are harmless — a top-level `cd` costs something only in
 * a session with concurrent agents holding worktrees.
 *
 * ## The default is `block`, and that is a decision, not a reading
 *
 * The paragraphs above are the argument for `warn` and they are left intact
 * because they are the honest case against what this now does. **Jason took
 * `block`** (#992), with the 32.7% in hand: the scoping to harnessed
 * projects is the answer to "mis-scoped rather than mis-tuned", and a rung
 * that costs a retype is preferred to one that costs a peer's half-day. The
 * first rung of the ladder exists and was skipped deliberately.
 *
 * `RUNGATE_CD_GUARD=warn` and `=off` are both still reachable, so reversing
 * this needs no code change — which is the property #1040 built the mode for.
 *
 * ## An unrecognised value is not silently a default
 *
 * It resolves to the default rung and the caller is TOLD which value it did
 * not understand. `0`, `{}` and silence being indistinguishable from success
 * is `.claude/rules/config-access.md`, and a typo'd
 * `RUNGATE_CD_GUARD=blcok` degrading quietly is that shape exactly. Note the
 * direction moved with the default: an unreadable value now refuses rather
 * than warns, which is the same "err toward refusal" this module takes
 * everywhere else.
 */
export type CdGuardMode = "warn" | "block" | "off";

/** The env var selecting the rung. Absent means `block` — see above. */
export const CD_GUARD_MODE_VAR = "RUNGATE_CD_GUARD";

/**
 * The rung taken when nothing selects one. Declared once so the decision is
 * a single site a mutation can move, and so `cdGuardMode`'s two default
 * paths — absent value and unrecognised value — cannot drift apart.
 */
export const CD_GUARD_DEFAULT_MODE: CdGuardMode = "block";

export interface CdGuardModeReading {
  mode: CdGuardMode;
  /** Set when the configured value was not recognised, naming it. */
  unrecognised?: string;
}

export function cdGuardMode(env: NodeJS.ProcessEnv = process.env): CdGuardModeReading {
  const raw = env[CD_GUARD_MODE_VAR];
  if (raw === undefined || raw === "") return { mode: CD_GUARD_DEFAULT_MODE };
  const v = raw.trim().toLowerCase();
  if (v === "warn" || v === "block" || v === "off") return { mode: v };
  return { mode: CD_GUARD_DEFAULT_MODE, unrecognised: raw };
}
