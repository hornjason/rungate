import { homedir } from "os";
import { join, resolve } from "path";

import { forEachChild, parse } from "unbash";
import { interpreterPrograms } from "./bash-write-guard";
import { isShellWord } from "./interpreters";

/**
 * Whether a `gh issue create` may run during VERIFY, and why not (#365).
 *
 * `hooks/VerifyPhaseLock.hook.ts` asked the question in eight lines:
 *
 *     if (cmd.includes('--label') && cmd.includes('follow-up')) process.exit(0);
 *
 * That is not a test that a label argument equals `follow-up`. It is a test
 * that the string `follow-up` appears SOMEWHERE in the command, so
 *
 *     gh issue create --label bug --title "Fix the follow-up handler"
 *
 * bypasses the lock entirely while applying no override label at all. A
 * detector whose input is the whole command string cannot tell an argument
 * from a word in a title — shape two of
 * `.claude/rules/checks-must-be-able-to-fail.md`, pointed outward: the guard
 * is wider than the thing it guards.
 *
 * The same shape hid a second bypass one line down. `cmd.includes('gh issue
 * comment')` is unreachable for a plain comment, because the create check
 * above it has already exited — but it IS reachable for
 * `gh issue comment … && gh issue create …`, where the comment clause
 * exempts the create clause.
 *
 * ## The second defect is about the tracker, not the hook
 *
 * `follow-up` means "follow-up work from a shipped issue", and it was the
 * only override, so anything filed during VERIFY had to claim an origin it
 * did not have. On 2026-10-13 an external audit of two consumer projects
 * surfaced three consumer-blocking defects here; #362, #363 and #364 all
 * wear `follow-up` and not one of them is follow-up work from a shipped
 * issue. An agent filtering that label to find loose ends from recent ships
 * gets three unrelated results. `external-audit` exists for exactly that
 * origin and is accepted here.
 *
 * ## What this is, and what it is not
 *
 * Stated because two rounds of commit security review walked the parser
 * inward and a third would too. **This is workflow discipline over `gh`
 * invocations reaching PreToolUse on Bash. It is not a sandbox.** It exists
 * to catch a reflex — an agent mid-VERIFY reaching for `gh issue create`
 * when `verifyBlockers[]` is the right place — and a reflex is defeated by
 * saying no to the command shapes someone actually types.
 *
 * So the parser is held to ordinary shapes: operators with or without
 * surrounding whitespace, newlines, subshells, command substitution
 * including backticks, quoted or not (#2722), a path-qualified binary, quoted arguments, trailing
 * `#` comments, backslash line continuations, and `-c` / `-lc` / `eval`
 * wrappers. **Every one of those was a measured bypass of an earlier version
 * of this file**, and each has a row in `test/verify-phase-lock.test.ts`.
 *
 * Out of scope ON PURPOSE, and not a gap to file:
 *
 * - `curl` against the REST API, or the GitHub MCP tools — neither is Bash,
 *   so the hook never sees them.
 * - `ssh host "gh issue create …"` — that runs on another machine against
 *   whatever repo it is configured for, and descending into every remote
 *   command mentioning `gh` buys false refusals, not safety.
 * - Variable indirection — `GH=gh; $GH issue create`. Resolving it means
 *   tracking assignments across clauses, which is the shell interpreter this
 *   file is explicitly not, and nobody reaches for `$GH` by reflex.
 * - A caller who writes a script and runs it.
 * - A `cd` in an earlier clause, which retargets the tracker invisibly.
 *   Resolving it needs directory state across clauses, same reason as above.
 *
 * Each of those takes a decision to get around the lock, and an agent that
 * has made that decision is a problem no matcher fixes. Chasing them trades
 * false refusals — which teach people to work around a guard — for
 * protection against someone already doing so.
 *
 * **Here-strings and here-documents left this list in #1302, and the entry is
 * kept here rather than deleted because the reason it gave was wrong.** It
 * read "a deliberate construction, not a reflex" — an argument about how
 * often a shape is typed, which is not a property of the input and cannot be
 * measured. What settled it was that the body of a heredoc had to be parsed
 * either way: `clauses` was reading the bodies that go into FILES, which is
 * the one case that is certainly not a command, and refusing real work for
 * it. Once `stripHeredocs` removes those, `interpreterPrograms` has to put
 * the executable ones back, and that binding returns herestrings in the same
 * list. So the scope widened as a consequence of fixing a false refusal, and
 * narrowing it again would mean writing a second decider that disagrees with
 * `lib/bash-write-guard.ts`. See `clauses` below.
 */

/** Labels that permit an issue to be filed mid-VERIFY, and what each means. */
export const OVERRIDE_LABELS: Record<string, string> = {
  "follow-up": "follow-up work from a shipped issue",
  "external-audit": "a defect found outside the ship loop",
};

/**
 * Shell operators that end one command and begin another.
 *
 * Emitted as their OWN tokens, which is the whole point. The first version
 * of this file split on whitespace alone, so `foo;gh issue create` and
 * `gh issue comment 1&&gh issue create` produced the tokens `foo;gh` and
 * `1&&gh` — and since those are not the word `gh`, `createsIssue` said no
 * and the lock allowed both. That is the same defect as the substring
 * matcher this file replaced, one layer in: a parser that disagrees with the
 * shell about where a command begins. Found by the commit security review,
 * not by me.
 *
 * A newline is in the list for the same reason. Without it,
 * `gh issue create --label follow-up` and `gh issue create --label bug` on
 * two lines are one clause, and the first line's override covers the second.
 *
 * Backticks are here for the same reason `(` and `)` are: they delimit a
 * command substitution, and without them `` `gh issue create` `` yields the
 * token `` `gh `` rather than `gh`.
 *
 * Longest first: `&&` must be tried before `&`, `||` before `|`.
 */
const OPERATORS = ["&&", "||", ";;", ";", "|", "&", "(", ")", "`", "\n"];

/**
 * Split a command the way a shell would, so an argument can be told from a
 * word inside a quoted string — and an operator from a word glued to one.
 *
 * Not a full shell parser and does not need to be: the only question is
 * where one command ends and the next begins, and which tokens are its
 * arguments. Unterminated quotes yield the rest of the string as one token,
 * which keeps a malformed command from splitting into things that look like
 * flags nobody wrote.
 */
export function tokenize(cmd: string): string[] {
  return scanTokens(cmd).tokens;
}

/**
 * `tokenize`'s scan. A `$(…)` or backtick substitution inside a double-quoted
 * string stays part of its word, as the shell keeps it (#2722).
 */
function scanTokens(cmd: string): { tokens: string[] } {
  const out: string[] = [];
  let cur = "";
  let quote: '"' | "'" | null = null;
  let started = false;
  const flush = () => {
    if (started) out.push(cur);
    cur = "";
    started = false;
  };
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i];
    if (c === "\\" && quote !== "'" && i + 1 < cmd.length) {
      // A backslash-newline is a line continuation: it joins, and adds
      // nothing. Treating it as an escaped character put a literal newline
      // inside the token, so `gh issue \⏎ create` produced `\ncreate` and
      // the lock allowed it — and wrapping a long command across lines is
      // something people do on purpose.
      if (cmd[i + 1] === "\n") {
        i++;
        continue;
      }
      cur += cmd[++i];
      started = true;
      continue;
    }
    // `#` starts a comment only at the start of a word, which is the shell's
    // own rule. Without it, `--label bug # --label follow-up` read the
    // commented-out override as a real one.
    if (!quote && !started && c === "#") {
      while (i < cmd.length && cmd[i] !== "\n") i++;
      i--;
      continue;
    }
    if (quote === '"' && c === "$" && cmd[i + 1] === "(") {
      const end = substitutionEnd(cmd, i + 2);
      cur += cmd.slice(i, end + 1);
      i = end;
      continue;
    }
    if (quote === '"' && c === "`") {
      let j = i + 1;
      while (j < cmd.length && cmd[j] !== "`") j += cmd[j] === "\\" ? 2 : 1;
      cur += cmd.slice(i, j + 1);
      i = j;
      continue;
    }
    if (quote) {
      if (c === quote) quote = null;
      else cur += c;
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      started = true;
      continue;
    }
    const op = OPERATORS.find(o => cmd.startsWith(o, i));
    if (op) {
      flush();
      out.push(op);
      i += op.length - 1;
      continue;
    }
    if (/\s/.test(c)) {
      flush();
      continue;
    }
    cur += c;
    started = true;
  }
  flush();
  return { tokens: out };
}

/**
 * The commands a command line runs, one array of words per command, read with
 * a bash grammar (`unbash`, #2727) and descending into `-c`.
 *
 * The grammar decides where every command begins and ends: inside a quoted
 * substitution, a nested one, a `case` branch, an unquoted heredoc's `$(…)`,
 * a subshell, and with ANSI-C quoting decoded. The hand-written tokenizer this
 * replaced misread each of those (#2719, #2723 review rounds), and each
 * misread let a filing or a board write through. A quoted heredoc expands
 * nothing, and its body yields no command, as the shell runs none.
 *
 * **A command the grammar reports malformed is not read a second way.** The
 * grammar can be wrong about valid bash: `unbash` 6.0.5 reads `case` as a
 * keyword in `echo "$(printf case x)"; gh issue create`, reports the
 * substitution unterminated, and the filing after it becomes part of a word.
 * #2735 read such a command again with the hand-written token reader, and each
 * of its review rounds found the next shape that reader misread. So each guard
 * asks `unreadableFiling()` first, and refuses a malformed command that names
 * `gh` as one it cannot read (#2743). Measured on 139,243 real commands: 97
 * parse with errors.
 *
 * Two places stay outside the grammar, because the shell hands them on as
 * text: a heredoc or herestring given to an interpreter (`interpreterPrograms`,
 * the same reading `lib/bash-write-guard.ts` uses), and an argument that is
 * itself a command (`bash -c '…'`, `eval '…'`, `commandArguments`). Each is
 * parsed in turn, to the same depth of 4.
 *
 * The recursion is why `echo 'gh issue create --label bug'` stays allowed
 * while `bash -c 'gh issue create --label bug'` does not. A quoted string is
 * data to `echo` and a command to a shell, and only the second one files an
 * issue.
 *
 * **There is deliberately no allowlist of shell names here.** The first
 * version had one, and removing it scored **0 red of 38**: a non-shell
 * interpreter's `-c` argument is source code, which quotes the command it
 * runs, so `createsIssue` never sees three adjacent words in it.
 */
export function clauses(cmd: string, depth = 0): string[][] {
  const out: string[][] = [];
  for (const text of [cmd, ...interpreterPrograms(cmd).map(p => p.program)]) {
    for (const c of parsedCommands(text).commands) {
      out.push(c);
      if (depth >= 4) continue; // a wrapper chain this deep is not an accident
      for (const inner of commandArguments(c)) out.push(...clauses(inner, depth + 1));
    }
  }
  return out;
}

/** An unbash syntax node, read structurally. */
type SyntaxNode = { type?: string; [key: string]: unknown };

/**
 * One command's words as the shell hands them to the program: its assignments
 * as written, its name, then its arguments with quotes removed and ANSI-C
 * quoting decoded. Redirections are not words, and an expansion stays as
 * written.
 */
function commandWords(node: SyntaxNode): string[] {
  const words: string[] = [];
  for (const p of (node.prefix as SyntaxNode[] | undefined) ?? []) {
    if (p.type === "Assignment") words.push(String(p.text));
  }
  const name = node.name as SyntaxNode | undefined;
  if (name !== undefined) words.push(String(name.value));
  for (const a of (node.suffix as SyntaxNode[] | undefined) ?? []) {
    if (a.type === "Word") words.push(String(a.value));
    else if (a.type === "Assignment") words.push(String(a.text));
  }
  return words;
}

/** Every command `text` runs, in source order, each as its words, and whether the grammar's reading of it is `malformed`. */
function parsedCommands(text: string): { commands: string[][]; looped: boolean[]; stdin: Array<string | null>; writes: boolean[]; inSubst: boolean[]; targets: string[]; malformed: boolean } {
  const commands: string[][] = [];
  // Parallel to `commands`: whether the command sits inside a `for`, `while`
  // or `until` (unbash reads the last two as `While`), #5154.
  const looped: boolean[] = [];
  // Parallel to `commands`: the text its standard input carries when a heredoc
  // or herestring feeds it, on the command itself, on a group or loop around
  // it, or through a pipeline ahead of it; null when its stdin is not one
  // (#5165, #5172).
  const stdin: Array<string | null> = [];
  // Parallel to `commands` (#5448): whether its output goes to a file, on the command itself or on a group, loop or pipeline around it.
  const writes: boolean[] = [];
  // Also parallel: whether the command sits inside a `$( )`, backtick or process substitution; and every file any redirect writes.
  const inSubst: boolean[] = [];
  const targets: string[] = [];
  let writing = 0;
  let substituting = 0;
  // `fed` is the stdin text the node inherits. It returns the text the node
  // hands on: what a pipeline's next stage reads.
  const walk = (node: SyntaxNode, inLoop: boolean, fed: string | null): string | null => {
    if (node.type === "Command") {
      const own = ownStdin(node);
      const eff = own.set ? own.text : fed;
      const words = commandWords(node);
      if (words.length > 0) {
        commands.push(words);
        looped.push(inLoop);
        stdin.push(eff);
        writes.push(writing > 0 || writesFile(node));
        inSubst.push(substituting > 0);
        targets.push(...redirectTargets(node));
      }
      forEachChild(node as never, ((c: SyntaxNode) => walk(c, inLoop, eff)) as never);
      return eff;
    }
    if (node.type === "Pipeline") {
      // Each stage reads the one before it. Which text a stage writes is not
      // knowable here (`sed` rewrites it), so it is taken to pass its stdin on
      // whole: the direction that refuses.
      let prev = fed;
      for (const stage of (node.commands as SyntaxNode[] | undefined) ?? []) prev = walk(stage, inLoop, prev);
      return prev;
    }
    let inner = fed;
    if (node.type === "Redirected") {
      const own = ownStdin(node);
      if (own.set) inner = own.text;
    }
    const writesHere = node.type === "Redirected" && writesFile(node);
    if (writesHere) writing++;
    if (node.type === "Redirected") targets.push(...redirectTargets(node));
    const substHere = node.type === "CommandExpansion" || node.type === "ProcessSubstitution";
    if (substHere) substituting++;
    // `for` and `select` run their word list once and only the body per
    // iteration; `while`/`until` run the condition each time, and a C-style
    // `for ((…))` runs its test and update each time, so all of those are
    // inside as a whole.
    const bodyOnly = node.type === "For" || node.type === "Select";
    const wholeLoop = node.type === "While" || node.type === "ArithmeticFor";
    // What a group, loop or subshell hands a pipeline's next stage is what its
    // last stdin-fed command hands on (`{ cat <<EOF; } | bash`), else what it read.
    let out = inner;
    forEachChild(node as never, ((c: SyntaxNode) => {
      const r = walk(c, inLoop || wholeLoop || (bodyOnly && c === node.body), inner);
      if (r !== null) out = r;
    }) as never);
    if (writesHere) writing--;
    if (substHere) substituting--;
    return out;
  };
  const script = parse(text) as unknown as SyntaxNode;
  walk(script, false, null);
  return { commands, looped, stdin, writes, inSubst, targets, malformed: malformed(script) };
}

/** Whether a node redirects its output into a file: `>`, `>>`, `&>`, `>|` to anything but `/dev/null` or another descriptor (`2>&1`). */
function writesFile(node: SyntaxNode): boolean {
  return redirectTargets(node).length > 0;
}

/** The files a node's redirects write: `>`, `>>`, `&>`, `>|` to anything but `/dev/null` or another descriptor. */
function redirectTargets(node: SyntaxNode): string[] {
  const redirects = [
    ...((node.prefix as SyntaxNode[] | undefined) ?? []),
    ...((node.suffix as SyntaxNode[] | undefined) ?? []),
    ...((node.redirects as SyntaxNode[] | undefined) ?? []),
  ];
  const out: string[] = [];
  for (const r of redirects) {
    if (r.type !== "Redirect") continue;
    if (!/^(?:>|>>|&>|&>>|>\|)$/.test(String(r.operator))) continue;
    const target = String((r.target as SyntaxNode | undefined)?.value ?? "");
    if (target !== "/dev/null" && !/^&?\d+$/.test(target)) out.push(target);
  }
  return out;
}

/**
 * What the redirections written on a node do to its standard input, as the
 * shell reads them: the LAST redirection of stdin wins, so a heredoc or
 * herestring sets its text, a later `< file` (or `<&3`) sets none, and one on
 * another descriptor (`3<<EOF`) is not stdin at all. `set` is false when the
 * node redirects no stdin, so it reads what it inherits. An unquoted heredoc's
 * expansions are left as written.
 */
function ownStdin(node: SyntaxNode): { set: boolean; text: string | null } {
  let set = false;
  let text: string | null = null;
  const redirects = [
    ...((node.prefix as SyntaxNode[] | undefined) ?? []),
    ...((node.suffix as SyntaxNode[] | undefined) ?? []),
    ...((node.redirects as SyntaxNode[] | undefined) ?? []),
  ];
  for (const r of redirects) {
    const fd = (r.descriptor as SyntaxNode | undefined)?.value;
    if (fd !== undefined && String(fd) !== "0") continue;
    if (r.type === "HereDoc") {
      set = true;
      text = String((r.body as SyntaxNode | undefined)?.text ?? "");
    } else if (r.type === "HereString") {
      set = true;
      text = String((r.target as SyntaxNode | undefined)?.value ?? "");
    } else if (r.type === "Redirect" && String(r.operator).startsWith("<")) {
      set = true;
      text = null;
    }
  }
  return { set, text };
}

/**
 * Programs that wrap another and are not the one a flag after them belongs to:
 * `timeout 5 grep -c x` runs `grep`, whose `-c` is a count. Not here: a runner
 * with a `-c` of its own (`su`, `runuser`, `script`, `flock`, `sg`).
 */
const TRANSPARENT = new Set(["env", "timeout", "nice", "nohup", "setsid", "time", "sudo", "doas", "command", "exec", "stdbuf", "ionice", "xargs"]);

/** Programs whose `-c` counts or measures, so its argument is text and never a command line. */
const COUNTERS = new Set([
  "grep", "egrep", "fgrep", "rgrep", "zgrep", "zegrep", "zfgrep", "rg", "ag", "ack",
  "wc", "cut", "head", "tail", "uniq", "sort", "fold", "column",
]);

const ASSIGNMENT_WORD = /^[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?\+?=/;

/**
 * What each wrapper in `TRANSPARENT` takes before the program it runs: the
 * short flags that take a value (`sudo -u bob`, `timeout -s KILL`, and attached
 * as `-ubob`), the long ones that do (`--user bob`; `--user=bob` carries its
 * own), and how many operands come first (`timeout`'s duration). A flag not
 * listed here takes none. #5172: a value read as the program made
 * `sudo -u "$u" bash` run a program called `$u`, and `sudo -u grep bash -c …`
 * run `grep`, a counter.
 */
const WRAPPER_ARGS: Record<string, { short: string; long: string[]; operands: number }> = {
  env: { short: "uCSa", long: ["unset", "chdir", "split-string", "argv0"], operands: 0 },
  timeout: { short: "ks", long: ["kill-after", "signal"], operands: 1 },
  nice: { short: "n", long: ["adjustment"], operands: 0 },
  nohup: { short: "", long: [], operands: 0 },
  setsid: { short: "", long: [], operands: 0 },
  time: { short: "fo", long: ["format", "output"], operands: 0 },
  sudo: {
    short: "ughpCDRrtTU",
    long: ["user", "group", "host", "prompt", "close-from", "chdir", "chroot", "role", "type", "command-timeout", "other-user"],
    operands: 0,
  },
  doas: { short: "uC", long: [], operands: 0 },
  command: { short: "", long: [], operands: 0 },
  exec: { short: "a", long: [], operands: 0 },
  stdbuf: { short: "ioe", long: ["input", "output", "error"], operands: 0 },
  ionice: { short: "cnpPu", long: ["class", "classdata", "pid", "pgid", "uid"], operands: 0 },
  xargs: { short: "ILnPsdEa", long: ["max-args", "max-procs", "max-chars", "max-lines", "delimiter", "arg-file", "eof"], operands: 0 },
};

/** How many words after `c[i]`, a flag of this wrapper, it takes as its value: 0 or 1. */
function flagValueWords(wrapper: string, flag: string): number {
  const spec = WRAPPER_ARGS[wrapper];
  if (flag.startsWith("--")) {
    const name = flag.slice(2);
    return !name.includes("=") && spec.long.includes(name) ? 1 : 0;
  }
  for (let j = 1; j < flag.length; j++) {
    if (spec.short.includes(flag[j])) return j === flag.length - 1 ? 1 : 0; // `-ubob` carries its value
  }
  return 0;
}

/**
 * Where the program this clause runs sits among its words: past assignments,
 * past each wrapper (`timeout 5`, `nice -n 5`, `env A=1`, `sudo -u bob`), its
 * flags with the values they take and the operands it takes (`WRAPPER_ARGS`),
 * or -1 when nothing is left. A wrapper's value spelled as a counter's name
 * (`sudo -u grep bash -c …`) is a value, never the program.
 */
function programAt(c: string[]): number {
  let wrapper: string | null = null;
  let operands = 0;
  let flagsDone = false;
  for (let i = 0; i < c.length; i++) {
    const w = c[i];
    if (ASSIGNMENT_WORD.test(w)) continue;
    if (wrapper !== null && !flagsDone && w === "--") {
      flagsDone = true;
      continue;
    }
    if (wrapper !== null && !flagsDone && w.startsWith("-")) {
      i += flagValueWords(wrapper, w);
      continue;
    }
    if (wrapper !== null && operands > 0) {
      operands--;
      continue;
    }
    const name = basename(w);
    if (!TRANSPARENT.has(name)) return i;
    wrapper = name;
    operands = WRAPPER_ARGS[name].operands;
    flagsDone = false;
  }
  return -1;
}
/**
 * The command lines this clause hands to a program that runs them: the word
 * after a `-c`, read by the program it belongs to (`programAt`), and everything
 * after `eval`. The program need not be a shell by name: `"$SHELL" -c '…'` and
 * `sg group -c '…'` run it, as `clauses` reads them. It is text when the
 * program is a counter (`grep -c`, `timeout 5 grep -c`, `wc -c`, `cut -c`),
 * which `COUNTERS` lists, so a program nobody listed reads as a runner. A
 * limit: `find … -exec grep -c … {} \;` and `git grep -c` read as runners, and
 * are refused only when the text after the flag is itself a create in a loop.
 */
function loopedInner(c: string[]): string[] {
  const out: string[] = [];
  const program = programAt(c);
  for (let i = 0; i < c.length; i++) {
    if (basename(c[i]) === "eval") {
      if (i + 1 < c.length) out.push(c.slice(i + 1).join(" "));
      break;
    }
    if (COMMAND_FLAG.test(c[i]) && i + 1 < c.length && program !== -1 && program < i && !COUNTERS.has(basename(c[program]))) {
      out.push(c[i + 1]);
    }
  }
  return out;
}

/**
 * Whether this word names a shell that reads a program from stdin: one of the
 * shells `isShellWord` knows, a version or restricted spelling of one
 * (`ksh93`, `rbash`, `mksh`), or the user's own, `"$SHELL"`. Decided by the
 * name alone, so `cat "$f" <<EOF` and `tee "$f" <<EOF` are never read as one.
 */
function runsAsShell(word: string): boolean {
  if (isShellWord(word)) return true;
  const name = basename(word).replace(/^\\/, "");
  return /^\$\{?SHELL\}?$/.test(word) || /^(?:(?:ba|da|z|k|mk|a)sh|rbash|rksh|rzsh|yash|sh)\d*$/.test(name);
}

/**
 * Whether this clause is a shell that reads its program from stdin: no `-c`,
 * and no script file operand unless `-s` came first (`bash -s "$f"` reads
 * stdin and `$f` is its `$1`; `bash check.sh` reads the file).
 */
function readsStdinProgram(c: string[]): boolean {
  // The program a wrapper runs (`programAt` reads past its flags and their values), when it is a shell by name.
  const program = programAt(c);
  if (program === -1 || !runsAsShell(c[program])) return false;
  let sawS = false;
  for (let i = program + 1; i < c.length; i++) {
    const w = c[i];
    if (w === "--") return sawS || i + 1 >= c.length;
    if (/^[-+][oO]$/.test(w) || w === "--rcfile" || w === "--init-file") {
      i++;
      continue;
    }
    if (/^-[A-Za-z]+$/.test(w)) {
      if (w.includes("c")) return false;
      if (w.includes("s")) sawS = true;
      if (/[oO]/.test(w)) i++; // `-eo pipefail`, `-oe pipefail`: o or O anywhere in a cluster takes the next word as its value
      continue;
    }
    if (w.startsWith("-") || w.startsWith("+")) continue;
    return sawS; // the first operand is a script file, unless -s made it an argument
  }
  return true;
}

/**
 * Whether this command runs a `gh issue create` (or an issue-creating
 * `gh api`) inside a shell loop (#5154).
 *
 * A loop of creates read as ONE filing against the daily budget whatever the
 * iteration count, and its `--body-file "$f"` names no file the dedupe can
 * open, so the budget could not fail on a loop. It reads to the depth of 4 that
 * `clauses` reads to, and a loop around `bash -c '…'` counts too: the inner
 * create runs once per iteration.
 *
 * A heredoc or herestring is attributed to the command it is written on
 * (`ownStdin`): when that command is a shell reading stdin
 * (`readsStdinProgram`), its text runs where the command does, in the loop or
 * out of it, #5165. Any other heredoc is read as on main, as not looped.
 */
export function loopedCreate(cmd: string, depth = 0, inherited = false): boolean {
  const main = parsedCommands(cmd);
  for (const text of [cmd, ...interpreterPrograms(cmd).map(p => p.program)]) {
    const read = text === cmd ? main : parsedCommands(text);
    for (let i = 0; i < read.commands.length; i++) {
      const c = read.commands[i];
      const loop = inherited || read.looped[i];
      if (loop && createsIssue(c)) return true;
      if (depth >= 4) continue;
      for (const inner of loopedInner(c)) if (loopedCreate(inner, depth + 1, loop)) return true;
      const fed = read.stdin[i];
      if (fed !== null && readsStdinProgram(c) && loopedCreate(fed, depth + 1, loop)) return true;
    }
  }
  return false;
}

/**
 * Whether the grammar's reading of a text cannot be trusted: it reported
 * errors, or a heredoc's delimiter never arrived. Bash only warns about the
 * second, but a filing behind an unclosed delimiter must not become invisible
 * (FG-43, kept from #1302), so it is unreadable too (#2743).
 */
function malformed(script: SyntaxNode): boolean {
  let unclosed = false;
  const walk = (node: SyntaxNode): void => {
    if (node.type === "HereDoc" && node.closing === undefined) unclosed = true;
    forEachChild(node as never, walk as never);
  };
  walk(script);
  return unclosed || ((script.errors as unknown[] | undefined)?.length ?? 0) > 0;
}

/** How every guard's refusal of a command it cannot read begins (#2743). */
export const UNREADABLE_COMMAND = "Cannot read this command";

/**
 * Whether a text names `gh` once the shell's joins are undone: a
 * backslash-newline, the `$` of a `$"…"` string, quotes and backslashes are
 * taken out, so `g\⏎h`, `g$""h` and `g"h"` all read as `gh` (#2746 review). Any
 * ANSI-C `$'…'` counts as well, since its escapes can spell anything. This
 * decides only which unreadable commands are refused, so it errs toward yes.
 *
 * A name built by expansion (`g${x}h`, `$(echo g)h`) is out of its reach, as
 * it is out of every reader's here: `commandWords` keeps an expansion as
 * written, so a well-formed `g${x}h issue create` is not read as a filing on
 * main either. Refusing every malformed command that holds an expansion
 * instead would refuse 72 of the 97 malformed commands in 139,574 real ones,
 * against the 26 that name gh: the misread that makes most of them malformed
 * is itself a `$( )`.
 */
function namesGh(text: string): boolean {
  if (text.includes("$'")) return true;
  const joined = text.replace(/\\\n/g, "").replace(/\$(?=["'])/g, "").replace(/["'\\]/g, "");
  return /\bgh\b/.test(joined);
}

/** Python, whose `-c` argument is Python, not a command line. */
const PYTHON = /^(python|pypy)[\d.]*$/;

/**
 * Does the `-c` at `i` belong to a Python? Only when the nearest word before
 * it that is not a flag is a Python, and that word is not itself a flag's
 * value (#2746 review round 7). Any earlier word used to count, so
 * `PYTHONPATH=/opt/python bash -c` and `sudo -u python bash -c` exempted the
 * shell's `-c`; and a value is not a program, so `bash --rcfile python -c`
 * is the shell's `-c` too.
 *
 * Every miss falls on the side of refusing: `python3 -X dev -c` and
 * `bash -x python3 -c` are read as command lines, and are refused when the
 * text is malformed bash that names gh.
 */
function pythonOwnsFlag(c: string[], i: number): boolean {
  let j = i - 1;
  while (j >= 0 && c[j].startsWith("-")) j--;
  if (j < 0 || !PYTHON.test(basename(c[j]))) return false;
  return j === 0 || !c[j - 1].startsWith("-");
}

/**
 * The command lines a clause hands a shell, for `unreadableFiling`: `eval`'s
 * arguments joined, and the word after every `-c` flag unless the flag
 * belongs to a Python (`pythonOwnsFlag`). The same reach as `commandArguments`, `clauses()`'s reader, so a
 * `-c` command line the grammar misreads is refused, whatever the shell is
 * called: `rbash`, `ksh93`, `osh`, `$SHELL`, or `bash -o pipefail -c`.
 * Reviews of #2746 named the next shell or flag each round that a list of
 * shell names was tried, and main's token reader read all of them.
 *
 * The cost is failing closed on a flag that is not a shell's: `grep -c 'gh ('`
 * carries text that is malformed bash and names gh, and is refused. Measured on
 * 139,619 real commands: 29 refused, 3 more than with a list of shell names.
 */
function shellCommandLines(c: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < c.length; i++) {
    if (basename(c[i]) === "eval") {
      if (i + 1 < c.length) out.push(c.slice(i + 1).join(" "));
      break;
    }
    if (!COMMAND_FLAG.test(c[i]) || i + 1 >= c.length) continue;
    if (!pythonOwnsFlag(c, i)) out.push(c[i + 1]);
  }
  return out;
}

/**
 * Why no guard can read this command, or null when it can (#2743).
 *
 * A command line the shell runs is unreadable when the grammar reports it
 * malformed (`malformed()`) and it names `gh`. That covers the command itself,
 * a heredoc handed to a shell, and the command lines `shellCommandLines`
 * finds, to the depth of 4 `clauses()` uses. A non-shell program's text (a
 * `python3 -c` argument, a heredoc handed to `node`) is not bash, so its
 * failing to parse as bash says nothing. A heredoc whose delimiter never arrives is different: that fault is
 * in the command line itself, whatever the heredoc feeds, and bash would take
 * the rest of the command as its body (#2746 review round 3).
 * Whether it names `gh` is `namesGh`'s reading.
 *
 * Every guard asks this before it reads the command, and so reads a command
 * one way only. #2735 read a malformed command a second time with the
 * hand-written token reader, and each of its review rounds found the next
 * shape that reader misread.
 */
export function unreadableFiling(cmd: string, depth = 0): string | null {
  const texts = [cmd, ...interpreterPrograms(cmd).filter(p => p.shell).map(p => p.program)];
  for (const text of texts) {
    const read = parsedCommands(text);
    if (read.malformed && namesGh(text)) {
      return (
        `${UNREADABLE_COMMAND}: the bash grammar reports it malformed and it names gh, so no guard can tell ` +
        "what it would run (#2743). Give each gh call a simple command of its own. Two known causes: the " +
        'word case as an argument inside $( ), as in "$(printf case x)", and a heredoc whose closing ' +
        "delimiter never arrives."
      );
    }
    if (depth >= 4) continue;
    for (const c of read.commands) {
      for (const inner of shellCommandLines(c)) {
        const why = unreadableFiling(inner, depth + 1);
        if (why !== null) return why;
      }
    }
  }
  return null;
}

/**
 * The offset of the `)` closing a `$(` whose text starts at `from`, or the end
 * of `cmd`. Inside it the quoting starts afresh, and a `#` starting a word is a
 * comment to the end of the line, as `tokenize` reads one (#2723 review).
 *
 * It does not read `case`: a pattern's `)` closes the substitution as any `)`
 * does, so a filing in a later branch is text in the outer word, as on main.
 * Rounds 2 to 5 of #2723 read case statements, and each round found the next
 * miss in that reading, so it was taken out (rule 5). How this file reads a
 * command at all is the follow-up issue's.
 */
function substitutionEnd(cmd: string, from: number): number {
  let depth = 0;
  let quote: '"' | "'" | null = null;
  for (let j = from; j < cmd.length; j++) {
    const c = cmd[j];
    if (c === "\\" && quote !== "'") {
      j++;
      continue;
    }
    if (quote !== null) {
      if (c === quote) quote = null;
      continue;
    }
    if (c === "#" && (j === from || /[\s;&|(]/.test(cmd[j - 1]))) {
      while (j < cmd.length && cmd[j] !== "\n") j++;
      continue;
    }
    if (c === "'" || c === '"') quote = c;
    else if (c === "(") depth++;
    else if (c === ")") {
      if (depth === 0) return j;
      depth--;
    }
  }
  return cmd.length;
}

/**
 * The directory the first `gh issue create` in this command runs in (#1833).
 *
 * **An issue is a repository object, so nothing about a filing may depend on
 * the session that happened to type it.** The gate used to hand every stage
 * `process.cwd()` — the directory the HOOK was spawned in, which is the
 * session's launch directory and not the command's. Measured 2026-11-06: one
 * `gh issue create` run in `rg-wt-1675` was attributed to `rg-wt-threads2`,
 * named a branch the command never touched, and reported a 735-byte
 * `--body-file` as unreadable because it looked for it in the other checkout.
 *
 * **The directory is IN the command, and that is not a coincidence.** This
 * repository forbids a top-level `cd` (`hooks/TopLevelCdGuard.hook.ts`), so
 * every command that runs somewhere other than the session's directory
 * spells that directory out — `(cd <path> && …)`. There is nowhere else to
 * read it from: the hook payload carries the SESSION's directory, which is
 * the value that was already wrong.
 *
 * **Subshell-aware, because the shell is.** A `cd` inside `( … )` or a
 * command substitution is undone when that scope closes, so
 * `(cd /a && echo) && gh issue create` files from `from` and not from `/a`.
 *
 * **It descends into `-c` and `eval` arguments, exactly where `clauses()`
 * does and for the same reason.** `bash -c "cd /wt/a && gh issue create …"`
 * is a filing — `createsIssue` sees it through that recursion — so a reader
 * of the top-level token stream alone would detect the filing and attribute
 * it to the session, which is the whole of #1833 reached by another route.
 * The inner scope's directory is discarded and only a filing found inside it
 * is kept, because a wrapper's `cd` does not outlive the wrapper.
 *
 * A command the grammar reports malformed, and that names `gh`, is refused by
 * every guard before this runs (`unreadableFiling`, #2743). On one that names
 * no `gh` there is no filing to place.
 *
 * ## Two documented limits, both asserted rather than assumed
 *
 * **One answer per command, taken at the FIRST filing.** A command filing
 * twice from two different directories would need two, and no such command
 * has ever been written here; one binding that is sometimes coarse beats two
 * that can disagree (`.claude/rules/checks-must-be-able-to-fail.md`, the
 * fourth shape).
 *
 * **A `cd` target the shell expands at run time is resolved as written.**
 * A variable, a command substitution, a glob or `~user` needs the shell's
 * state, not the command's text. Written out, it names a directory that does
 * not exist, so the gate cannot read a body, a plan or a committed config
 * there, and it refuses. That is the safe direction. Leaving the directory
 * alone instead, as review round 2 of #2735 had it, read the session's
 * checkout, where a stale `--body-file` is readable and wrong (round 3).
 * `cd -` still leaves the directory alone: it needs `OLDPWD`. A bare `cd` IS
 * resolvable and goes to `homedir()`, and so are `~` and `~/path`.
 */
export function filingDirectory(cmd: string, from: string): string {
  return scanForFiling(cmd, from, 0).found ?? from;
}

/**
 * One scope's worth of the scan: the filing's directory if this text files,
 * and the directory the text ends in. A walk of the grammar `clauses()` reads
 * (#2727), in source order:
 *
 * - a `cd` moves the directory of the scope it runs in;
 * - a subshell, and a command or process substitution, is a scope of its own,
 *   entered with the directory it is read in, and its `cd` does not outlive it;
 * - a command's substitutions run before the command, in its directory;
 * - a wrapper's command argument (`bash -c '…'`) runs in the directory the
 *   wrapper was invoked from, and only a filing found inside it is kept.
 *
 * A heredoc or herestring handed to an interpreter is scanned after the
 * command, in the directory the command ends in, as it was before the grammar.
 * `depth` bounds the recursion at the same 4 `clauses()` uses.
 */
function scanForFiling(
  cmd: string,
  from: string,
  depth: number,
): { found: string | null; dir: string } {
  const top = { dir: from };
  let found: string | null = null;

  const run = (node: SyntaxNode, scope: { dir: string }): void => {
    if (found !== null) return;
    if (node.type === "Subshell" || node.type === "CommandExpansion" || node.type === "ProcessSubstitution") {
      const inner = { dir: scope.dir };
      forEachChild(node as never, ((c: SyntaxNode) => run(c, inner)) as never);
      return;
    }
    if (node.type !== "Command") {
      forEachChild(node as never, ((c: SyntaxNode) => run(c, scope)) as never);
      return;
    }
    forEachChild(node as never, ((c: SyntaxNode) => run(c, scope)) as never);
    if (found !== null) return;
    const words = commandWords(node);
    if (words.length === 0) return;
    if (createsIssue(words)) {
      found = scope.dir;
      return;
    }
    if (depth < 4) {
      for (const inner of commandArguments(words)) {
        const nested = scanForFiling(inner, scope.dir, depth + 1);
        if (nested.found !== null) {
          found = nested.found;
          return;
        }
      }
    }
    if (words[0] === "cd") scope.dir = cdTarget(words.slice(1), scope.dir);
  };

  run(parse(cmd) as unknown as SyntaxNode, top);
  if (depth < 4) {
    for (const p of interpreterPrograms(cmd)) {
      if (found !== null) break;
      const nested = scanForFiling(p.program, top.dir, depth + 1);
      if (nested.found !== null) found = nested.found;
    }
  }
  return { found, dir: top.dir };
}

/** Where a `cd` with these arguments lands, or `dir` when it cannot be read. */
function cdTarget(args: string[], dir: string): string {
  const path = args.filter(a => !a.startsWith("-"));
  if (path.length === 0) return args.includes("-") ? dir : homedir();
  if (path.length > 1) return dir;
  const target = path[0];
  if (target === "~") return homedir();
  if (target.startsWith("~/")) return join(homedir(), target.slice(2));
  return resolve(dir, target);
}

/**
 * Arguments of this clause that are themselves commands. A shell's `-c` runs
 * the one word after it. `eval` runs ALL its arguments, joined with spaces into
 * one command line, so a filing split across them (`eval 'gh issue' create`)
 * or after an earlier argument is read as the shell reads it (#2746 review
 * round 2).
 */
export function commandArguments(tokens: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (basename(t) === "eval") {
      if (i + 1 < tokens.length) out.push(tokens.slice(i + 1).join(" "));
      break;
    }
    if (COMMAND_FLAG.test(t) && i + 1 < tokens.length) out.push(tokens[i + 1]);
  }
  return out;
}

/** The program a token names, ignoring any path it was reached by. */
const basename = (t: string) => t.split("/").pop()!;

/**
 * `gh api` flags that do NOT consume the following token.
 *
 * **Read off `gh api --help` on 2026-11-06, not guessed.** Rounds 1 and 2
 * of #1805 each repaired one spelling of this parser that had been reasoned
 * about rather than enumerated, and the enumeration immediately produced
 * two things neither round had: `--allow-escape-sequences` was missing from
 * this set, and `-f` is `--raw-field` while `-F` is `--field` — the
 * opposite of what the round-1 comment said.
 *
 * Everything else beginning with `-` is assumed to take a value, which is
 * the same conservative convention `BOOLEAN_FLAGS` follows above: guessing
 * that a flag takes a value makes the scan skip a token it should have
 * read, and the failure is a filing the gate does not recognise — visible.
 * Guessing the other way desyncs the scan and makes a flag's VALUE read as
 * the endpoint, which is a filing recognised against the wrong URL.
 */
export const API_BOOLEAN_FLAGS = new Set([
  "--allow-escape-sequences",
  "--paginate",
  "-i",
  "--include",
  "--silent",
  "--slurp",
  "--verbose",
]);

/**
 * Flags of `gh api` whose value is a `key=value` field.
 *
 * `-F`/`--field` is typed and `-f`/`--raw-field` is a string; the
 * distinction does not matter to a gate reading titles. Both also accept
 * `key=@path` and `key=@-` to take the value from a file or stdin — a
 * DECLARED limit here: the key is seen, so the clause is still recognised
 * as a filing, but the value resolves to the literal `@path` rather than
 * the file's contents, so the dedupe compares a path. That is the safe
 * direction — adjudicated, not missed — and it is written down rather than
 * left for a sixth round to find.
 */
const API_FIELD_FLAGS = new Set(["--field", "-F", "--raw-field", "-f"]);

/** A `gh api` clause, read in one walk. */
export interface ApiCall {
  /** The first positional token — the endpoint — or `null`. */
  readonly endpoint: string | null;
  /** `-X`/`--method`, upper-cased, or `null` when it was not given. */
  readonly method: string | null;
  /** Every `key=value` field, last on the LINE wins, as `gh` reads them. */
  readonly fields: Map<string, string>;
  /** Was a body supplied with `--input`? */
  readonly hasInput: boolean;
}

/**
 * ONE walk over a `gh api` clause's tokens.
 *
 * ai-review round 1 of #1805 raised four findings and all four were this
 * function not existing. The first cut read the endpoint with its own loop
 * and the method and fields with `flagValues`, which consults
 * `BOOLEAN_FLAGS` — the set belonging to `gh issue create`. So
 * `gh api --silent -f title=… repos/o/r/issues`, which files an issue,
 * desynced: `--silent` was assumed to take a value, the scan skipped the
 * `-f`, and the clause resolved to no fields and no method. Two scanners
 * with two grammars over one command, and only one of them had been told
 * which command it was reading.
 *
 * Reading the fields in one pass is also what makes *last wins* true. The
 * first cut collected every `-f` and then every `-F`, so
 * `-F title=A -f title=B` landed on `A` — the opposite of what `gh` sends.
 *
 * ## Two deliberate readings
 *
 * **`--` does not end the walk.** pflag treats it as end-of-options, so a
 * real `gh` may well reject what follows; this skips it and keeps reading,
 * which can only make a clause MORE likely to be seen as a filing. That is
 * the safe direction for a gate, and `--` becoming the endpoint was a
 * filing that walked straight through.
 *
 * **An unknown flag takes a value**, the same convention `BOOLEAN_FLAGS`
 * follows: guessing that way costs a skipped token and an unrecognised
 * filing, which is visible. Guessing the other way desyncs the scan and
 * reads a flag's value as the endpoint — a filing recognised against the
 * wrong URL, which is worse and quieter.
 */
export function apiCall(tokens: string[]): ApiCall | null {
  const rest = afterGhSubcommand(tokens, "api");
  if (rest === null) return null;
  let endpoint: string | null = null;
  let method: string | null = null;
  let hasInput = false;
  const fields = new Map<string, string>();
  for (let i = 0; i < rest.length; i++) {
    const t = rest[i];
    if (t === "--") continue;
    if (!t.startsWith("-") || t === "-") {
      // Normalised HERE and nowhere else. Five consumers read this field;
      // normalising at each of them is five chances to forget, and round 3
      // of #1805 is what forgetting once costs.
      if (endpoint === null) endpoint = barePath(t);
      continue;
    }
    // **The attached short form is resolved BEFORE the `=` split, and the
    // order is the whole of it.** `-ftitle=x` is one token whose value is
    // itself a `key=value` pair, so splitting on the first `=` reads the
    // flag as `-ftitle` and drops the field — and a field flag's value is
    // ALWAYS a pair, so the one attached form that matters was the only
    // one that could not work. ai-review round 2 of #1805; the round
    // before it shipped this as a comment with no case behind it.
    let name = t;
    let value: string | null = null;
    const attached = t.startsWith("--") ? null : /^-([A-Za-z])(.+)$/.exec(t);
    if (attached !== null) {
      name = `-${attached[1]}`;
      value = attached[2];
    } else {
      const eq = t.indexOf("=");
      if (eq !== -1) {
        name = t.slice(0, eq);
        value = t.slice(eq + 1);
      }
    }
    if (value === null && !API_BOOLEAN_FLAGS.has(name) && i + 1 < rest.length) {
      value = rest[++i];
    }
    if (name === "--input") hasInput = true;
    else if (name === "-X" || name === "--method") {
      if (value !== null) method = value.toUpperCase();
    } else if (API_FIELD_FLAGS.has(name) && value !== null) {
      const at = value.indexOf("=");
      if (at > 0) fields.set(value.slice(0, at), value.slice(at + 1));
    }
  }
  return { endpoint, method, fields, hasInput };
}

/** The REST issues COLLECTION — `repos/<owner>/<repo>/issues`, nothing deeper. */
const ISSUES_COLLECTION = /^\/?repos\/([^/?]+)\/([^/?]+)\/issues\/?(?:\?.*)?$/;

/**
 * An endpoint as a bare path, whichever way it was written.
 *
 * `gh api` takes a fully-qualified URL as well as a path — it is how a
 * Link-header pagination URL is replayed and how a GitHub Enterprise host
 * is addressed — and posts it exactly the same way. ai-review round 3 of
 * #1805: `https://api.github.com/repos/o/r/issues` matched neither the
 * collection regex nor `graphql`, so a filing spelled that way walked
 * around a gate that had just been widened twice.
 *
 * The `/api/v3` and `/api` prefixes are GHES's REST and GraphQL mounts.
 * Stripping them makes the two hosts one shape, which is the point: a
 * second regex per host is a second decider.
 */
function barePath(endpoint: string): string {
  const withoutHost = endpoint.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]+/i, "");
  return withoutHost.replace(/^\/api(?:\/v3)?\//, "/").replace(/^\//, "");
}

/**
 * The `owner/repo` a `gh api` filing targets, or `null`.
 *
 * The REST path carries it; a GraphQL `createIssue` carries a
 * `repositoryId`, which is an opaque node id and not a slug, so that one is
 * honestly `null` rather than guessed at. `null` means the dedupe runs
 * against the session's default repo, which is the existing behaviour for
 * a `gh issue create` with no `--repo`.
 */
export function apiFilingRepo(tokens: string[]): string | null {
  const call = apiCall(tokens);
  const m = call === null ? null : ISSUES_COLLECTION.exec(call.endpoint ?? "");
  return m === null ? null : `${m[1]}/${m[2]}`;
}

/**
 * The fields of a REST issues-collection filing, or `null`.
 *
 * `null` for every clause that is not one — including `graphql`, which has
 * its own reader — so a caller gets a map only when the map means what it
 * thinks it means.
 */
export function apiRestFields(tokens: string[]): Map<string, string> | null {
  const call = apiCall(tokens);
  if (call === null || !ISSUES_COLLECTION.test(call.endpoint ?? "")) return null;
  return call.fields;
}

/**
 * The GraphQL `query` variables this clause passes, or `null`.
 *
 * `gh api graphql -f query='mutation($title: String!){…}' -f title="…"` is
 * the form `gh`'s own documentation recommends, because it avoids escaping
 * quotes by hand. ai-review round 1 of #1805: the first cut read literals
 * out of the document only, so the idiomatic spelling resolved to an empty
 * title and an empty body — counted as a filing and compared against
 * nothing, which is the one outcome worse than not counting it.
 */
export function graphqlVariables(tokens: string[]): Map<string, string> | null {
  const call = apiCall(tokens);
  if (call === null || call.endpoint !== "graphql") return null;
  return call.fields;
}

/** The tokens after `gh <sub>`, or `null` when this clause is not that. */
function afterGhSubcommand(tokens: string[], sub: string): string[] | null {
  for (let i = 0; i + 1 < tokens.length; i++) {
    if (basename(tokens[i]) === "gh" && tokens[i + 1] === sub) return tokens.slice(i + 2);
  }
  return null;
}

/** A `mutation { … createIssue( … ) … }` in a GraphQL document. */
const CREATE_ISSUE_MUTATION = /\bmutation\b[\s\S]*\bcreateIssue\s*\(/;

/**
 * The GraphQL document this clause sends, or `null`.
 *
 * `gh api graphql` takes it as the `query` field whichever field flag
 * spells it.
 */
export function graphqlDocument(tokens: string[]): string | null {
  return graphqlVariables(tokens)?.get("query") ?? null;
}

/**
 * Does this clause create an issue?
 *
 * Three spellings, one decider (#1759). Measured on 2026-11-02, the first
 * two of these returned nothing: `gh api repos/<o>/<r>/issues` and a
 * `createIssue` GraphQL mutation both file an issue and neither is spelled
 * `gh issue create`, so two of three filings walked around the gate that
 * exists to count them.
 *
 * Compared on the basename, because `/usr/bin/gh issue create` and
 * `./gh issue create` are the same command and the first version of this
 * function allowed both.
 *
 * ## Reading is not filing, and that is the hard half
 *
 * `repos/<o>/<r>/issues` is the LIST endpoint as well as the create
 * endpoint; the method is what separates them, and `gh api` chooses POST
 * implicitly when any field is supplied. So a create is *fields present or
 * POST asked for*, and an explicit `GET`/`HEAD` is a read whatever else is
 * on the line.
 *
 * The regex stops at the collection — `issues/1759/comments` is deeper and
 * is not a filing. That boundary is load-bearing rather than tidy: this
 * gate's own refusals tell an agent to post a comment instead, so a parser
 * that read any `gh api` touching `issues` would refuse the remedy it
 * prescribes.
 */
export function createsIssue(tokens: string[]): boolean {
  for (let i = 0; i + 2 < tokens.length; i++) {
    if (basename(tokens[i]) === "gh" && tokens[i + 1] === "issue" && tokens[i + 2] === "create") {
      return true;
    }
  }
  const call = apiCall(tokens);
  if (call === null) return false;
  const { endpoint, method, fields, hasInput } = call;
  if (method === "GET" || method === "HEAD") return false;
  if (endpoint === "graphql") {
    // `--input` puts the document in a file, or on stdin, and this does
    // not read it. A document nobody read is UNMEASURED, not absent, and
    // UNMEASURED adjudicates — the same reading the REST arm below already
    // takes of the same flag. ai-review round 3 of #1805 found the two
    // arms disagreeing about one flag, which is the only fact that makes
    // either of them wrong.
    return hasInput || CREATE_ISSUE_MUTATION.test(fields.get("query") ?? "");
  }
  if (!ISSUES_COLLECTION.test(endpoint ?? "")) return false;
  return fields.size > 0 || hasInput || method === "POST";
}

/**
 * Flags whose next argument is a command string rather than data.
 *
 * `-c`, but also `-lc` and `-ic`: short flags combine, and only the last
 * letter takes the argument, so `sh -lc "…"` is a login shell running a
 * command. Both of those were allowed until the second security review.
 */
const COMMAND_FLAG = /^-[A-Za-z]*c$/;

/**
 * Flags of `gh issue create` that do NOT consume the following token.
 *
 * Everything else that looks like a flag is assumed to take a value, which
 * is the conservative direction here — see `labelValues`.
 */
const BOOLEAN_FLAGS = new Set(["-w", "--web", "-h", "--help", "--recover-only"]);

/**
 * The values passed to `--label` / `-l`, in both the spaced and `=` forms.
 *
 * `gh` accepts a comma-separated list in one flag, so `--label a,b` is two
 * labels and not one named `a,b`.
 *
 * **A token that is another flag's value is data, not a flag.** Scanning for
 * `--label=` anywhere in the clause reintroduced #365 exactly — the defect
 * this whole file exists to fix — through the back door:
 *
 *     gh issue create --label bug --title "--label=follow-up"
 *
 * `gh` gives that title to the issue and applies only `bug`; the old scan
 * read the title as an override and allowed it. Found by the third round of
 * commit security review, and it is the same bypass as the original with one
 * more layer of quoting. The unquoted form is the same command — the shell
 * strips the quotes either way, so the quoting is not what makes it work.
 *
 * So the walk tracks arity the way `gh`'s own flag parser does: a flag
 * consumes the next token unless it is known to be boolean. An unknown flag
 * is assumed to take a value, which can only ever cause a `--label` to be
 * MISSED — and a missed label is a refusal, the direction this guard is
 * allowed to be wrong in.
 */
export interface FlagQuery {
  /** The long form, with its dashes: `--label`. */
  long: string;
  /** The short form, with its dash: `-l`. Omit when there is none to read. */
  short?: string;
  /** `gh` reads `--label a,b` as two labels. A title is one value. */
  commaSeparated?: boolean;
}

/** `--label` / `-l`, the one query this file's own decision needs. */
export const LABEL_FLAG: FlagQuery = { long: "--label", short: "-l", commaSeparated: true };

/**
 * Short flags of `gh issue create` whose value may be ATTACHED: `-lfollow-up`.
 *
 * `-a` assignee, `-b` body, `-F` body-file, `-l` label, `-m` milestone,
 * `-p` project, `-t` title, `-T` template, `-R` repo. `-w` and `-h` are
 * boolean and live in `BOOLEAN_FLAGS`.
 *
 * **One table, consulted by every query, because where a token ends is a
 * property of the COMMAND and not of the question being asked.** The first
 * cut of this made it a per-query letter, so a walk looking for `--title`
 * recognised `-tFoo` as attached while a walk looking for `--label` read the
 * same token as an unknown flag and blindly consumed the one after it. Two
 * readings of one command line, disagreeing about token boundaries — found
 * by the AI review on #1282, which is right that the consequence is a
 * silently dropped argument: `gh issue create -tFoo --body "…"` lost the
 * body, so the finding arrived with no symptom and escaped the dedupe.
 *
 * It is a real change to `labelValues`, and in the direction of accuracy.
 * `gh issue create -aalice --label follow-up` applies the override label and
 * was REFUSED before this, because `-aalice` ate the `--label`. That was the
 * accepted error direction — a missed label is a refusal — but it was still
 * a wrong answer about a command somebody can type, and nothing about the
 * widening lets a label be read where none was written: the token after an
 * attached short is now parsed on its own merits rather than swallowed, and
 * it still has to BE a `--label` argument to count. An unknown short flag is
 * absent from this table and keeps the old conservative default.
 */
const VALUE_SHORT_FLAGS = new Set(["a", "b", "F", "l", "m", "p", "t", "T", "R"]);

/** `-lfollow-up` — a short flag with its value glued on. */
const ATTACHED_SHORT = /^-([A-Za-z])[^-=]/;

/**
 * The values passed to one flag of a `gh issue create` clause.
 *
 * One arity walk, parameterised, so a second reader of the same clause — see
 * `lib/issue-filing-gate.ts`, which needs `--title` and `--body` — agrees with
 * this one about where a flag's value is. Two walks would disagree the first
 * time either learned a flag the other did not have.
 */
export function flagValues(tokens: string[], q: FlagQuery): string[] {
  const out: string[] = [];
  const add = (v: string) => {
    for (const part of q.commaSeparated === true ? v.split(",") : [v]) {
      const t = q.commaSeparated === true ? part.trim() : part;
      if (t) out.push(t);
    }
  };
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (!t.startsWith("-") || t === "-" || t === "--") continue;

    const eq = t.indexOf("=");
    if (eq !== -1) {
      const name = t.slice(0, eq);
      if (name === q.long || name === q.short) add(t.slice(eq + 1));
      continue; // `--flag=value` carries its own value; it consumes nothing
    }
    if (t === q.long || t === q.short) {
      if (i + 1 < tokens.length) add(tokens[++i]);
      continue;
    }
    // `-lfollow-up` — pflag lets a short flag carry its value attached. Its
    // value is IN the token, so it consumes nothing whether or not it is the
    // flag this query is collecting. That second half is the fix: a query
    // that skipped it here would also skip the `continue` and eat the next
    // token, which is the desync `VALUE_SHORT_FLAGS` exists to prevent.
    const attached = ATTACHED_SHORT.exec(t);
    if (attached !== null && VALUE_SHORT_FLAGS.has(attached[1])) {
      if (q.short === `-${attached[1]}`) add(t.slice(2));
      continue;
    }
    if (!BOOLEAN_FLAGS.has(t)) i++; // this flag eats the next token
  }
  return out;
}

export function labelValues(tokens: string[]): string[] {
  return flagValues(tokens, LABEL_FLAG);
}

/**
 * The single place that decides. `null` means allow.
 *
 * One exported function so there is one binding to mutate. Asked per clause
 * rather than per command: a command that comments on an issue AND creates
 * one is a create, and the old substring form let the first half excuse the
 * second.
 */
export function verifyPhaseRefusal(cmd: string): string | null {
  const unreadable = unreadableFiling(cmd);
  if (unreadable !== null) return `[VerifyPhaseLock] ${unreadable}`;
  const offending = clauses(cmd).filter(createsIssue);
  if (offending.length === 0) return null;

  const names = Object.keys(OVERRIDE_LABELS);
  const allowed = offending.every(c => labelValues(c).some(l => names.includes(l)));
  if (allowed) return null;

  return (
    "[VerifyPhaseLock] During VERIFY phase, use verifyBlockers[] in " +
    "workflow-state.json instead of creating new issues. To override, apply a " +
    "label that states where the issue came from: " +
    names.map(n => `--label ${n} (${OVERRIDE_LABELS[n]})`).join(", ") +
    ". The label must be a real --label argument; a matching word in the title " +
    "is not an override."
  );
}

// ---------------------------------------------------------------------------
// #5448: a line whose commands the grammar reads, and none of which can write to GitHub.
// ---------------------------------------------------------------------------

/** Programs whose arguments are only ever data: they run no text they are given, so a close keyword or `$( )` in one closes nothing. */
const DATA_HEADS = new Set([
  "echo", "printf", "cat", "tee", "grep", "wc", "head", "tail", "cut", "ls", "cd", "mkdir", "touch", "date", "true", "false", ":", "pwd", "sleep", "chmod", "basename", "dirname",
]);

/** Interpreters that run a script FILE named by their first operand, where an eval flag before it makes the next word the program. */
const SCRIPT_RUNNERS = /^(?:bun|node|nodejs|deno|tsx|python[\d.]*|pypy[\d.]*|ruby|perl|php)$/;
const EVAL_FLAG = /^(?:--(?:eval|print|import|require|loader|experimental-loader)(?:=.*)?|-[A-Za-z]*[ecpErxRBFM][A-Za-z]*)$/;

/** Words that could spell a write to GitHub: gh, a state or merge word, the harness's own close path. Deliberately loose: it only decides what falls through. */
const SPELLS_GH = /\bgh\b|github-op|clos|issue|merge|reopen|\bPATCH\b|\bstate\b|\bapi\b/i;

/** A write spelled out in an argument: the text of a script's operand that names a close, a merge, a state change or the harness's own close path. A script given it is not proved. */
const LITERAL_WRITE = /\bgh\b[^\n]{0,80}?\b(?:issue|pr)\s+(?:close|merge|edit|reopen)\b|github-op|\bPATCH\b|state[=\s]+["']?closed|\bcloseIssue\b/i;

/** `gh` clauses that cannot close, relabel or merge: reads, and a comment (`gh issue close --comment` is a close, not a comment). */
const GH_PLAIN: Record<string, ReadonlySet<string>> = {
  issue: new Set(["view", "list", "status", "comment"]),
  pr: new Set(["view", "list", "status", "diff", "checks", "comment"]),
  run: new Set(["view", "list"]),
  repo: new Set(["view", "list"]),
  release: new Set(["view", "list"]),
  auth: new Set(["status"]),
  search: new Set(["issues", "prs", "repos", "code", "commits"]),
};

/** Whether this `gh` clause (its words from `gh` on) is a read or a comment: one that cannot change an issue's or pull request's state. */
function ghClauseIsPlain(c: string[]): boolean {
  const api = apiCall(c);
  // Fields turn an unspecified method into a POST; with an explicit GET they are query parameters.
  if (api !== null) return api.endpoint !== null && (api.method === "GET" || (api.method === null && api.fields.size === 0 && !api.hasInput));
  const positional: string[] = [];
  for (let i = 1; i < c.length && positional.length < 2; i++) {
    if (/^(?:-R|--repo|--hostname)$/.test(c[i])) { i++; continue; }
    if (c[i].startsWith("-")) continue;
    positional.push(c[i]);
  }
  return positional.length === 2 && GH_PLAIN[positional[0]]?.has(positional[1]) === true;
}

/**
 * #5448: true only when the bash grammar reads the whole line, at every depth of `$( )`, `bash -c`, `eval` and heredoc bodies it
 * hands to a shell, and no command in it can write to GitHub or run text the grammar did not read. Anything else is `false`, and
 * the caller reads the line as before. Text inside a heredoc body, a quoted argument, a query string or a commit message is the
 * data words of ONE clause: a close keyword or an expansion there is not a command (`clauses` walks only what runs).
 *
 * A clause is proved harmless when its program is a literal word and one of: `gh` reading or commenting (`ghClauseIsPlain`); a
 * `DATA_HEADS` program or a data `git` subcommand; a script-file interpreter given a file, with no eval flag before it, whose
 * arguments spell no gh word; any other program whose arguments spell no gh word. A program that runs text (`eval`, `source`, `.`,
 * a shell reading a program on stdin, `ssh`, an interpreter's `-e` program) with a gh word anywhere in its arguments is not
 * proved, nor is any program that runs a file once a data clause spelled a gh word (a script written, then run).
 */
export function provesNoGhWrite(cmd: string): boolean {
  // A close spelled out in the text (a message, a heredoc body, an echo) is what the readings before this one pinned as refused.
  if (LITERAL_WRITE.test(cmd) || ENVIRONMENT_RESET.test(cmd) || UNREAD_SHAPE.test(cmd) || NESTED_BACKTICK.test(cmd.replace(/'[^']*'/g, "''"))) return false;
  if (unreadableFiling(cmd) !== null) return false;
  // The stance (#5448, Ops round 3): the gate proves "no gh write" only for a line holding none of these; any other line falls through.
  if (substBodyHoldsGh(cmd) || ZSH_EVAL_QUALIFIER.test(cmd)) return false;
  if (hasUnbalancedExpansion(cmd)) return false;
  const all: Array<{ c: string[]; stdin: string | null; writes: boolean; inSubst: boolean }> = [];
  const written: string[] = [];
  let malformedSeen = false;
  const walk = (text: string, depth: number): void => {
    for (const t of [text, ...interpreterPrograms(text).map(p => p.program)]) {
      const read = parsedCommands(t);
      if (read.malformed) malformedSeen = true;
      written.push(...read.targets);
      read.commands.forEach((c, i) => {
        all.push({ c, stdin: read.stdin[i], writes: read.writes[i], inSubst: read.inSubst[i] });
        // `loopedInner`, not `commandArguments`: a counter's `-c` (`wc -c FILE`) hands its value to no shell.
        if (depth < 4) for (const inner of loopedInner(c)) walk(inner, depth + 1);
      });
    }
  };
  walk(cmd, 0);
  if (malformedSeen) return false;
  if (all.length === 0) return false; // a line the grammar reads no command from (a stray keyword, a comment) is not proved
  let dataSpells = false;
  let gitSeen = false;
  let writtenText: string[] = [];
  const printed: string[] = [];
  const runners: Array<{ words: string[]; name: string; exec: boolean; inSubst: boolean }> = [];
  for (const { c, stdin, writes, inSubst } of all) {
    const p = programAt(c);
    if (p > 0 && c.slice(0, p).some(w => ASSIGNMENT_WORD.test(w))) return false; // `X=1 prog`: the variable may change what runs
    if (p === -1) {
      // Assignments only: their substitutions were walked as clauses of their own. A wrapper that took every word as a flag or a
      // flag's value (`env -S 'gh …'` runs its value) names no program the reading can see.
      if (c.every(w => ASSIGNMENT_WORD.test(w))) continue;
      return false;
    }
    const head = c[p];
    if (!/^[\w.\/~+:@%-]+$/.test(head) && head !== "[") return false; // an expansion, glob or quote-built name: unread
    const name = basename(head);
    if (!headIsBare(cmd, head)) return false; // a quoted or path-spelled program name
    const rest = c.slice(p + 1);
    const fed = stdin !== null && SPELLS_GH.test(stdin);
    if (name === "gh") {
      if (head !== "gh" || c.slice(p).some(w => /\$\(|`|\$\{/.test(w)) || !ghClauseIsPlain(c.slice(p))) return false;
      // A noun or verb spelled through quotes (`gh "issue" view`) is a word the reading cannot place.
      if (c.slice(p + 1).filter(w => !w.startsWith("-")).slice(0, 2).some(w => /^[a-z]+$/.test(w) && !unquotedWord(cmd, w))) return false;
      continue;
    }
    if (name === "echo" || name === "printf") {
      // A print of one or two letters builds a name piece by piece (`printf g; printf h`).
      if (rest.some(w => /^[A-Za-z]{1,2}$/.test(w))) return false;
    }
    if (DATA_HEADS.has(name)) {
      if (fed || rest.some(w => SPELLS_GH.test(w))) dataSpells = true;
      if (name === "echo" || name === "printf" || name === "cat") printed.push(...rest.filter(w => !w.startsWith("-")), ...(stdin !== null ? [stdin] : []));
      if (name === "tee") written.push(...rest.filter(w => !w.startsWith("-")));
      if (writes || name === "tee") writtenText.push(...rest.filter(w => !w.startsWith("-")), ...(stdin !== null ? [stdin] : []));
      continue;
    }
    if (name === "git") {
      if (!gitIsData(rest)) return false;
      gitSeen = true;
      if (fed || rest.some(w => SPELLS_GH.test(w))) dataSpells = true;
      continue;
    }
    if (fed) return false; // a program is handed text that spells gh
    const exec = runsAsShell(head) || SCRIPT_RUNNERS.test(name);
    if (!exec && name !== "sed") return false; // a program the reading knows nothing about (`sort --compress-program`, `trap`, `find -exec`, `docker`)
    if (name === "sed" && !sedIsData(rest, cmd)) return false; // `sed e` and `s///e` run text, `-f` reads a script, `-i` and `w` write
    if (runsAsShell(head) && readsStdinProgram(c)) return false;
    // `xargs sh -c`: the words its stdin carries become the program's arguments, built where this reading cannot see them.
    if (exec && c.slice(0, p).some(w => basename(w) === "xargs")) return false;
    runners.push({ words: rest, name, exec, inSubst });
  }
  const runsSomething = runners.some(r => r.exec);
  // Text written to a file on a line that runs a program may be that program's script: only a plain literal is let through.
  if (runsSomething && writtenText.some(t => !PLAIN_TEXT.test(t))) return false;
  // A print piped into `tee`, or written by a group, is no more plain than one redirected on its own command.
  if (runsSomething && written.length > 0 && printed.some(t => BUILDS_TEXT.test(t))) return false;
  // `git commit` runs hooks and `git status` reads `core.fsmonitor`: a line that writes one, or a file named by a variable, is not proved.
  if (gitSeen && written.some(t => /[$`]/.test(t) || GIT_SCRIPT_PATH.test(t))) return false;
  const lower = written.map(t => t.toLowerCase());
  for (const r of runners) {
    if (r.exec && r.inSubst) return false; // a substitution that runs a script: what it prints is spliced into the line
    if (r.exec && runsAsShell(r.name)) {
      const script = r.words.find(w => !w.startsWith("-"));
      const program = r.words.some(w => /^-[A-Za-z]*c/.test(w)); // `bash -c TEXT`: the operand is a program the recursion read
      if (!program && script !== undefined && /[$`]/.test(script)) return false; // the script to run is an expansion
      if (r.words.some(w => /\$\(\s*cat\b/.test(w))) return false; // a script handed the content of a file
    }
    // A file the line writes is a file the line may run: the script a shell or interpreter is given.
    if (r.exec) {
      const script = r.words.find(w => !w.startsWith("-"));
      if (script !== undefined && lower.includes(script.toLowerCase())) return false;
    }
    if (dataSpells && r.exec) return false; // a program runs something while text that spells gh was written or printed on the line
    const text = r.words.join(" ");
    if (/[;&|]\s*(?:(?:ba|z|k|da)?sh|eval|source)\b/.test(text) && /\$|`/.test(text)) return false;
    if (SCRIPT_RUNNERS.test(r.name) && r.words.some(w => /^-[A-Za-z]*i/.test(w) && !/^--/.test(w))) return false; // in-place edit
    if (!SPELLS_GH.test(text)) continue;
    if (!SCRIPT_RUNNERS.test(r.name)) return false;
    // A runner whose first operand is no script file (`python3 -m timeit`, `bun exec`) runs the text it is given.
    const firstOperand = r.words.find(w => !w.startsWith("-"));
    if (firstOperand === undefined || !SCRIPT_FILE.test(firstOperand)) return false;
    // An eval flag anywhere (`node --import x -e`, `ruby -I lib -e`: a flag's value is not the script), or `gh` as a word of its own
    // (`bun x.ts gh -R a/b issue close 5` hands the script a command). A quoted sentence is one word: prose, data.
    if (r.words.some(w => EVAL_FLAG.test(w) || w === "gh")) return false;
    if (r.words.findIndex(w => !w.startsWith("-")) === -1) return false;
  }
  return true;
}

/** Text a print or heredoc may write to a file on a line that runs a program: no expansion but `$?` `$!` `$$`, no escape, no format but a bare `%s`, no gh or close word, no word that prints, encodes or runs. */
const PLAIN_TEXT = /^(?!.*(?:\\|\$(?![?!$])|`|%(?!s)|[*?[{]|\b(?:printf|echo|base64|eval|bash|sh|source)\b))(?!.*(?:\bgh\b|clos|issue|merge)).*$/is;

/** An assignment that changes what the shell runs or how it finds a program (PATH, an `ENV`-style startup file, an exported variable the tools read), anywhere on the line. */
const PROGRAM_VARIABLE = String.raw`PATH|path|fpath|BASH_ENV|ENV|IFS|PS4|PROMPT_COMMAND|SHELLOPTS|CDPATH|FPATH|LD_\w+|DYLD_\w+|GIT_\w+|GH_\w+|HOME|SHELL|\w*EDITOR|VISUAL|BROWSER|\w*PAGER|NODE_OPTIONS|NODE_PATH|PERL5OPT|PERL5LIB|PERLLIB|RUBYOPT|RUBYLIB|PYTHON\w+|BUN_\w+|NPM_\w+`;
// Any form of binding: `=`, `+=`, `:=`, `printf -v`, `read`, `select`, a for-list, `path=(…)`. A variable the line runs as a program, editor, pager or PATH entry.
const ENVIRONMENT_RESET = new RegExp(
  String.raw`(?<![\w$])(?:export\s+|declare\s+(?:-x\s+)?|typeset\s+|local\s+)?(?:${PROGRAM_VARIABLE})(?:\+?=|\[\w+\]\+?=)|\$\{(?:${PROGRAM_VARIABLE}):?=|\b(?:printf\s+-v|read(?:\s+-\w+)*|select|for)\s+(?:${PROGRAM_VARIABLE})\b|\btrap\b|\balias\b`,
);

/** A script file operand of an interpreter. */
const SCRIPT_FILE = /\.(?:[cm]?[jt]sx?|py|rb|pl|php|sh)$/;

/** A zsh glob qualifier group whose flags include `e` (any delimiter): `*(e:…:)`, `*(.e:…:)`, `*(Ne{…})`. */
const ZSH_EVAL_QUALIFIER = /[*?\])~]\([^)\s]*e/;

/** Whether the body of any `$( )`, `$(( ))`, `$[ ]` or backtick on the line holds a gh word, at any depth and inside any quotes. */
function substBodyHoldsGh(cmd: string): boolean {
  const GH_BODY = /\bgh\b|github-op|\bissue\b|\bPATCH\b/i;
  // Single-quoted text is data unless a variable, a here-string or an array takes it (`x='y[$(G)]'`, `read s <<< '…'`), where a later expansion re-reads it.
  const takesQuoted = /(?:=|<<<\s*|-v\s+\w+\s+|\[|\()\s*$/;
  // Heredoc bodies: a quoted delimiter makes the body data; an unquoted one expands `$( )` but its apostrophes are plain characters.
  const docs: Array<{ from: number; to: number; quoted: boolean }> = [];
  for (const h of cmd.matchAll(/<<-?[ \t]*(['"]?)(\w+)\1[^\n]*\n/g)) {
    const from = (h.index ?? 0) + h[0].length;
    // The delimiter line is found by string comparison, never by building a pattern from the command's own text.
    let to = cmd.length;
    for (let at = from; at < cmd.length; ) {
      const nl = cmd.indexOf("\n", at);
      const lineEnd = nl < 0 ? cmd.length : nl;
      if (cmd.slice(at, lineEnd).trim() === h[2]) { to = at; break; }
      at = lineEnd + 1;
    }
    docs.push({ from, to, quoted: h[1] !== "" });
  }
  for (let i = 0; i < cmd.length; i++) {
    const doc = docs.find(d => i >= d.from && i < d.to);
    if (doc?.quoted) { i = doc.to; continue; }
    if (doc === undefined && cmd[i] === "'" && cmd[i - 1] !== "\\") {
      const close = cmd.indexOf("'", i + 1);
      if (close >= 0 && !takesQuoted.test(cmd.slice(0, i))) { i = close; continue; }
    }
    let end = -1;
    let inner: string | null = null;
    if (cmd.startsWith("$(", i)) {
      let depth = 1, j = i + 2;
      for (; j < cmd.length && depth > 0; j++) depth += cmd[j] === "(" ? 1 : cmd[j] === ")" ? -1 : 0;
      end = j;
      if (!cmd.startsWith("$((", i)) inner = cmd.slice(i + 2, depth === 0 ? j - 1 : j);
    } else if (cmd.startsWith("$[", i)) {
      end = cmd.indexOf("]", i);
      if (end < 0) end = cmd.length;
    } else if (cmd[i] === "`" && cmd[i - 1] !== "\\") {
      end = cmd.indexOf("`", i + 1);
      if (end < 0) end = cmd.length;
      inner = cmd.slice(i + 1, end);
    }
    if (end < 0 || !GH_BODY.test(cmd.slice(i, end + 1))) continue;
    // A substitution that is itself a command the gate proves harmless (a `gh api` read) runs no write.
    if (inner !== null && provesNoGhWrite(inner)) continue;
    return true;
  }
  return false;
}

/** A path git runs or reads as configuration: hooks, `.git/`, husky, a config or attributes file. */
const GIT_SCRIPT_PATH = /(?:^|\/)(?:\.git|\.husky|hooks)(?:\/|$)|gitconfig|gitattributes|gitmodules|(?:^|\/)config$/i;

const SED_PRINT = /^(?:(?:\d+|\$)(?:,(?:\d+|\$))?)?[pPdq]$/;

/** The whole script is one `s` command: `sDfromDtoDflags` with a delimiter that is no letter, digit, space or backslash, and flags of g, p, I or digits (no `e`, no `w`). A character walk, no backtracking. */
function sedSubstitutes(script: string): boolean {
  if (script.length < 4 || script[0] !== "s") return false;
  const d = script[1];
  if (/[A-Za-z0-9\s\\]/.test(d)) return false;
  const parts = script.slice(2).split(d);
  return parts.length === 3 && /^[gpI0-9]*$/.test(parts[2]);
}

const SED_SCRIPT = { test: (s: string): boolean => SED_PRINT.test(s) || sedSubstitutes(s) };

/** Whether a `sed` clause's words (after `sed`) only print, delete or substitute: no `-i`, `-f`, `-e`, `--expression`, no `e` or `w` command. A `$var` script is read from the `for` list that sets it. */
function sedIsData(rest: string[], cmd: string): boolean {
  const flags = rest.filter(w => w.startsWith("-"));
  if (flags.some(w => !/^-[nErsu]+$/.test(w))) return false;
  const script = rest.find(w => !w.startsWith("-"));
  if (script === undefined) return false;
  if (SED_SCRIPT.test(script)) return true;
  const v = /^\$\{?(\w+)\}?$/.exec(script);
  if (v === null) return false;
  const list = new RegExp(`\\bfor\\s+${v[1]}\\s+in\\s+([^;\\n]+?)\\s*;`).exec(cmd);
  // Any other binding of the name (`=`, `+=`, `:=`, `printf -v`, `read`, `select`, `declare`) feeds the script from text no one read.
  if (list === null || new RegExp(`(?<![\\w$])${v[1]}\\+?=|\\$\\{${v[1]}:?=|\\b(?:printf\\s+-v|read(?:\\s+-\\w+)*|select|declare|typeset|local|export)\\s+(?:-\\w+\\s+)*${v[1]}\\b`).test(cmd)) return false;
  if ((cmd.match(new RegExp(`\\bfor\\s+${v[1]}\\s+in\\b`, "g")) ?? []).length !== 1) return false; // a second binding feeds the script from a list no one read
  const items = list[1].match(/"[^"]*"|'[^']*'|\S+/g) ?? [];
  return items.length > 0 && items.every(i => SED_SCRIPT.test(i.replace(/^["']|["']$/g, "")));
}

/** A print that assembles text: an escape other than `\n`, a format other than `%s`, a backtick or a substitution. */
const BUILDS_TEXT = /\\(?!n)|%(?!s)|`|\$\(|\$\{/;

/** Whether `word` stands somewhere on the line with no quote or other character glued to it. */
function unquotedWord(cmd: string, word: string): boolean {
  return new RegExp(`(?:^|[\\s;&|(){}])${word}(?=[\\s;&|(){}<>]|$)`).test(cmd);
}

/** Shapes the grammar's reading cannot vouch for: a hook file written, an escaped substitution, arithmetic, a substitution that opens a heredoc. */
const UNREAD_SHAPE = /\.git\/hooks|\\\$\(|\$\(\(|\$\(\s*cat\s*<<|\[\[|\(\(|\blet\s|\bprintf\s+-v\b|\$\{[^}]*@|\$\{\w+\[|\$\{\w+:(?![-=+?])|\$\{\(|\$\[|\b\w+\[[^\]]*\]\+?=(?![>=~])|\*\(e:|\b[\w-]+\s*\(\)\s*\{|\bfunction\s+[\w-]/;

/** A backtick body that holds a `$( )`, read outside single quotes (text in them is data). */
const NESTED_BACKTICK = /(?<!\\)`[^`]*\$\(/;

/** A `${` or `$(` left open, or a `${` holding another expansion: the grammar and the shell may split the word differently. */
function hasUnbalancedExpansion(cmd: string): boolean {
  let s = cmd;
  for (let i = 0; i < 8; i++) {
    const next = s.replace(/\$\{[^${}`]*\}/g, "");
    if (next === s) break;
    s = next;
  }
  if (s.includes("${")) return true;
  return (cmd.match(/\$\(/g) ?? []).length > (cmd.match(/\)/g) ?? []).length;
}

/** Long `git` options that run no program and read no config; every other option, or a word that is an expansion, is not proved. */
const GIT_SAFE_LONG = /^--(?:message|file|author|date|short|stat|name-only|name-status|oneline|porcelain|no-pager|cached|staged|quiet|all|amend|no-edit|verbose|allow-empty|decorate|graph|abbrev-commit|no-verify|no-gpg-sign|signoff|branch|color|no-color|no-merges|first-parent|since|until|max-count|pretty|format)(?:=[^$\`]*)?$/;
const GIT_DATA_SUB = new Set(["add", "commit", "log", "diff", "status", "show", "rev-parse", "branch", "tag", "ls-files", "rev-list", "stash", "worktree"]);

/** Whether a `git` clause (its words after `git`) is one that runs no program its arguments name. */
function gitIsData(rest: string[]): boolean {
  const sub = rest.find(w => !w.startsWith("-"));
  if (sub === undefined || !GIT_DATA_SUB.has(sub) || rest.indexOf(sub) !== 0) return false; // an option before the subcommand (`-c`, `-C`, `--exec-path`)
  for (const w of rest.slice(1)) {
    if (/^[$`]/.test(w)) return false; // an option held or produced by an expansion
    if (w.startsWith("--") && !GIT_SAFE_LONG.test(w)) return false;
    if (/^-[A-Za-z]/.test(w) && !w.startsWith("--") && /[uOcx]/.test(w)) return false; // -u upload-pack, -O pager, -c config
  }
  return true;
}

/** The program name as the line spells it: the word appears unquoted and not path-qualified somewhere on the line. */
function headIsBare(cmd: string, head: string): boolean {
  const esc = head.replace(/[.*+?^${}()|[\]\\\/]/g, "\\$&");
  return new RegExp(`(?:^|[\\s;&|(){}'"])${esc}(?=[\\s;&|(){}<>]|$)`).test(cmd);
}
