import { forEachChild, parse } from "unbash";
import { malformed, programAt, runsAsShell } from "./issue-create-override";

/**
 * #5405: whether a command line that IssueCloseGuard refuses for reading text (built text that is run, a command substitution,
 * an expansion in a command word) runs no issue close, proved from the bash grammar.
 *
 * This is an ALLOWLIST that refuses by default. A line clears only when every rule below holds; anything the reader does not
 * understand keeps the refusal. It can clear a line main refuses, never refuse one main passes (the caller asks only after
 * main's own reading refused). The rules:
 *
 *  1. The line parses clean.
 *  2. Every command word is literal, or a name bound once, unconditionally, at the top level, to a literal.
 *  3. Every `gh` clause, at its resolved words, reads `none` by main's own reader (`readClause`).
 *  4. A runner (a shell named anywhere as the program) takes a literal `-c` string, read by this reader in turn, or a literal
 *     script file; one that reads stdin (a pipe, a heredoc, no operand, `-s`) refuses. `eval` and `source` likewise.
 *  5. A file the line writes (a redirect target, or a path-like word in the arguments of a command that is not a pure reader)
 *     may not be the file another command executes: its script operand, a path used as a command, an assignment or `--flag=`
 *     value. A write whose name cannot be read refuses when anything on the line executes a file.
 *  6. An inline interpreter program (`perl -e`, `awk`, `python -c`, `node -e`, `sed`) that spells a way to run a command or write a
 *     file refuses.
 *
 * The writers and runners are never listed by name for rules 4 and 5: the name flows (rule 5), so `tee`, `/usr/bin/tee`,
 * `cp /dev/stdin f`, `1<>f` and `>&2f` are one case. The lists that remain are the program words rule 6 reads and the
 * wrappers that run their arguments (`RUNS_ARGS`); `test/issue-close-guard-corpus-diff.test.ts` is the net under both.
 */

/** Main's reader of one command line, handed in so this file imports nothing from the hook. */
export type ReadClause = (text: string) => { kind: string };

const refuse = (why: string): never => {
  throw new Error(why);
};

type Node = { type?: string; [key: string]: unknown };
interface Word { text: string; value: string; literal: boolean; resolved: boolean }
interface Clause { words: Word[]; p: number; name: string; piped: boolean }
interface Mark { name: string | null; owner: Clause | null }
interface Scope { src: string; counts: Map<string, number>; dynamic: boolean; bound: Map<string, string>; functions: Set<string> }
interface State { clauses: Clause[]; writes: Mark[]; execs: Mark[]; readClause: ReadClause }
interface Ctx { cond: boolean; deep?: boolean }

const base = (w: string): string => w.replace(/^\\/, "").split("/").pop()!;
/** Programs that only print or read: their words are neither written names nor executed names. */
const READERS = new Set(["cat", "grep", "egrep", "fgrep", "rg", "head", "tail", "wc", "ls", "cut", "test", "[", "[[", "diff", "stat", "echo", "printf", "cd", ":", "true", "false", "date", "sleep", "seq", "pwd", "basename", "dirname", "mkdir", "touch", "rm", "tr"]);
/** Programs that run text or a file named among their words. */
const INTERPRETERS = new Set(["perl", "python", "python2", "python3", "ruby", "node", "nodejs", "bun", "bunx", "deno", "php", "lua", "make", "osascript", "tsx", "ts-node", "npx", "npm", "pnpm", "yarn", "awk", "gawk", "mawk", "nawk", "sed", "jq", "env"]);
/** Programs that run their arguments as a command in a way `programAt` does not read past. */
const RUNS_ARGS = new Set(["find", "ssh", "su", "watch", "parallel", "script", "at", "batch", "sg", "runuser", "nsenter", "chroot", "unshare", "flock", "tmux", "screen", "expect", "strace", "ltrace", "gdb", "valgrind", "perf", "docker", "podman", "kubectl", "systemd-run", "busybox", "builtin", "coproc", "trap", "cron", "crontab", "launchctl", "osascript"]);
/** Programs that change how a later word is read or found: refused outright. */
const NEVER = new Set(["alias", "unalias", "shopt", "enable", "hash", "builtin", "coproc", "set -k"]);
const RISKY_NAME = /^(?:PATH|IFS|ENV|BASH_ENV|BASHOPTS|SHELLOPTS|PROMPT_COMMAND|PS4|SHELL|LD_\w+|DYLD_\w+|NODE_OPTIONS|PERL5OPT|PERL5LIB|RUBYOPT|PYTHONSTARTUP|BUN_OPTIONS|CDPATH|GLOBIGNORE)$/;
const SETTERS = new Set(["read", "printf", "declare", "typeset", "local", "export", "readonly", "getopts", "mapfile", "readarray", "unset", "let", "select"]);
/** Programs whose options name a program to run. */
const PROGRAM_OPTION = /^--?(?:compress-prog|pager|open-files-in-pager|upload-pack|receive-pack|exec|ext-diff|textconv|editor|rsh|ssh|sendmail|smtp-server|shell|run|to-command|use-compress-program|checkpoint-action)|^-[OTcC]$|^--(?:comp|pag|open|exec|ext|text|use-c)/;
/** Files a tool or shell finds and runs by itself. */
const AUTO_FOUND = /(?:^|\/)(?:\.?zshenv|\.?zshrc|\.?zprofile|\.?zlogin|\.?bashrc|\.?bash_profile|\.?bash_login|\.?profile|\.?envrc|makefile|gnumakefile|justfile|package\.json|\.husky|pre-commit|post-commit|pre-push|post-merge)\b|\.git\/hooks|\.config\/|\.gitconfig|\.npmrc|\.ssh\/|\.aliases?$/i;
const INTERPRETER_FLAG_FREE = new Set(["env", "make", "bunx", "npx", "npm", "pnpm", "yarn"]);
const EXEMPT_TARGET = /^\/dev\/(?:null|stdout|stderr|stdin|tty|fd\/\d+)$/;
/** Words that make an inline program run a command or write a file. */
const PROGRAM_RUNS = /\b(?:system|exec[a-z]*|open[a-z]*|sysopen|qx|readpipe|syscall|popen|rename|unlink|link|symlink|truncate|fork|eval|require|do|spawn\w*|child_process|subprocess|os|Bun|Deno|writeFile\w*|appendFile\w*|getline|ENVIRON|pipe|IO|Process|File|Kernel|shell_exec|passthru|proc_open|fputs|file_put_contents)\b|`|\bsh\b|(?:^|[^|])\|(?:[^|]|$)/;
const AWK_WRITES = /(?:print|printf)[^;}]*(?<![-=!<>])>(?!=)|close\s*\(/;
const PERL_EVALS = /\bs(.).{0,400}?\1.{0,400}?\1[a-zA-Z]*e/;
const SED_RUNS = /(?:^|[;{}\n])\s{0,40}[ewWrR]\b|\bs(.).{0,400}?\1.{0,400}?\1[a-zA-Z0-9]*[ew]|\/[0-9gpIiMm]*[ew]\b/;

const isSimple = (part: Node): boolean => {
  const t = part.type;
  if (t === "Literal" || t === "SingleQuoted" || t === "AnsiCQuoted") return true;
  if (t === "DoubleQuoted") return ((part.parts as Node[] | undefined) ?? []).every(isSimple);
  return false;
};

/** A word as the shell will build it, with a bound name read as its literal. `literal` is false for any expansion, glob or brace. */
function resolveWord(w: Node | undefined, scope: Scope): Word {
  if (w === undefined) return { text: "", value: "", literal: true, resolved: false };
  const text = String(w.text ?? "");
  const parts = w.parts as Node[] | undefined;
  if (!parts) return { text, value: String(w.value ?? text), literal: true, resolved: false };
  let value = "";
  let literal = true;
  let resolved = false;
  const take = (ps: Node[]): void => {
    for (const p of ps) {
      if (isSimple(p) && p.type !== "DoubleQuoted") value += String(p.value ?? p.text ?? "");
      else if (p.type === "DoubleQuoted") take((p.parts as Node[] | undefined) ?? []);
      else if ((p.type === "SimpleExpansion" || (p.type === "ParameterExpansion" && p.operation === undefined)) && scope.bound.has(nameOf(p))) {
        value += scope.bound.get(nameOf(p))!;
        resolved = true;
      } else {
        literal = false;
        value += String(p.text ?? "");
      }
    }
  };
  take(parts);
  return { text, value: literal ? value : String(w.value ?? text), literal, resolved };
}
const nameOf = (p: Node): string => (p.type === "SimpleExpansion" ? String(p.text).slice(1) : String(p.parameter ?? ""));

/** Count what is assigned anywhere in a script, at any depth: a name bound exactly once, at the top level, is read as its literal. */
function countBindings(root: Node, src: string): { counts: Map<string, number>; dynamic: boolean } {
  const counts = new Map<string, number>();
  let dynamic = /\$\{[A-Za-z_]\w*:?=/.test(src) || (src.match(/\(\([^]*?\)\)/g) ?? []).some(m => /(?:^|[^=!<>])=(?:$|[^=])/.test(m));
  const bump = (n: string, by: number): void => void counts.set(n, (counts.get(n) ?? 0) + by);
  const walk = (node: Node): void => {
    if (node.type === "Command") {
      const items = [...((node.prefix as Node[] | undefined) ?? []), ...((node.suffix as Node[] | undefined) ?? [])];
      for (const a of items) if (a.type === "Assignment") bump(String(a.name), /\+=|\[/.test(String(a.text).split("=")[0] + "=") || String(a.text).includes("+=") ? 2 : 1);
      const head = base(String((node.name as Node | undefined)?.value ?? ""));
      if (head === "eval" || head === "source" || head === ".") dynamic = true;
      if (SETTERS.has(head)) {
        for (const a of items) {
          if (a.type !== "Word") continue;
          const t = String(a.value);
          if (/[$*?[`]/.test(t) && !/^[-\w]+$/.test(t)) dynamic = true;
          const n = t.replace(/[=[].*/, "");
          if (/^\w+$/.test(n)) bump(n, 2);
        }
      }
    }
    if ((node.type === "For" || node.type === "Select") && node.name) bump(String((node.name as Node).value), 2);
    forEachChild(node as never, ((c: Node) => walk(c)) as never);
  };
  walk(root);
  return { counts, dynamic };
}

const norm = (s: string): string => s.toLowerCase().replace(/^["']|["']$/g, "").replace(/\/(?:\.?\/)+/g, "/").replace(/^(?:\.\/)+/, "");
const fileName = (s: string): string => s.replace(/\/+$/, "").split("/").pop() ?? "";
// One file spelled two ways (`//`, `/./`, `..`, `~`, a `cd` before the run) shares its file name, so a shared file name is the same file.
const same = (a: string, b: string): boolean =>
  a === b || (fileName(a) === fileName(b) && !/^\.{0,2}$/.test(fileName(a))) || (a.length >= 3 && b.length >= 3 && (a.includes(b) || b.includes(a)));
const pathLike = (w: string): boolean => !w.startsWith("-") && /[./]/.test(w);

function quoted(w: Word): string {
  if (!w.literal) return w.text;
  return /^[\w@%+=:,./{}-]+$/.test(w.value) ? w.value : `'${w.value.replace(/'/g, `'\\''`)}'`;
}

function formatPrintf(fmt: string, args: string[]): string {
  let out = "";
  let rest = [...args];
  do {
    out += fmt.replace(/%[-0-9.]*[sbdi]/g, () => rest.shift() ?? "").replace(/\\n/g, "\n").replace(/\\t/g, "\t");
  } while (rest.length > 0 && /%[-0-9.]*[sbdi]/.test(fmt));
  return out;
}

function handleRunner(c: Clause, scope: Scope, st: State, depth: number): void {
  const w = c.words;
  let i = c.p + 1;
  let mode: "c" | "file" | "stdin" = "stdin";
  let operand = -1;
  for (; i < w.length; i++) {
    const x = w[i].value;
    if (x === "--") { i++; break; }
    if (/^[-+][oO]$/.test(x) || x === "--rcfile" || x === "--init-file") { i++; continue; }
    if (/^-[A-Za-z]+$/.test(x)) {
      if (x.includes("c")) { mode = "c"; operand = i + 1; break; }
      if (x.includes("s")) { mode = "stdin"; break; }
      if (/[oO]/.test(x)) i++;
      continue;
    }
    if (x.startsWith("-") || x.startsWith("+")) continue;
    break;
  }
  if (mode === "c") {
    // the command string is the next word that is not a flag
    while (operand < w.length && /^-[A-Za-z]+$/.test(w[operand]?.value ?? "") === true && !w[operand].literal) operand++;
    const s = w[operand];
    if (!s || !s.literal) refuse("a shell's -c string is not a literal");
    if (c.words.slice(0, c.p).some(x => x.value === "xargs") && /\{\}|-I|-i/.test(w.map(x => x.value).join(" "))) refuse("xargs replaces text in the -c string");
    analyze(s.value, depth + 1, st);
    return;
  }
  if (mode === "stdin" && !(i < w.length && !w[i].value.startsWith("-") && !w[i].value.startsWith("+") && w[i - 1]?.value !== "-s")) refuse("a shell reads its program from stdin");
  const file = w[i];
  if (!file || !file.literal || /^(?:\/dev\/|<\(|-$)/.test(file.value)) refuse("a shell's script operand is not a literal file");
  st.execs.push({ name: norm(file.value), owner: c });
}

function handleCommand(node: Node, scope: Scope, ctx: Ctx, piped: boolean, st: State, depth: number): void {
  const prefix = (node.prefix as Node[] | undefined) ?? [];
  const suffix = (node.suffix as Node[] | undefined) ?? [];
  const words: Word[] = [];
  const marks: Mark[] = [];
  const owner: Clause = { words, p: -1, name: "", piped };
  const redirect = (r: Node): void => {
    const op = String(r.operator);
    const target = resolveWord(r.target as Node | undefined, scope);
    if (!/^(?:>|>>|>\||&>|&>>|>&|<>)$/.test(op)) return;
    if (op === ">&" && /^(?:\d+|-)$/.test(target.text)) return;
    if (target.literal && EXEMPT_TARGET.test(target.value)) return;
    marks.push({ name: target.literal ? norm(target.value) : null, owner });
  };
  for (const a of prefix) {
    if (a.type === "Assignment") {
      const n = String(a.name);
      if (RISKY_NAME.test(n)) refuse(`${n} is assigned`);
      const v = resolveWord(a.value as Node | undefined, scope);
      words.push({ text: String(a.text), value: String(a.text), literal: v.literal, resolved: false });
      if (v.literal && v.value) st.execs.push({ name: norm(v.value), owner });
    } else if (a.type === "Redirect") redirect(a);
  }
  const nameNode = node.name as Node | undefined;
  if (nameNode) words.push(resolveWord(nameNode, scope));
  for (const s of suffix) {
    if (s.type === "Word") words.push(resolveWord(s, scope));
    else if (s.type === "Assignment") words.push({ text: String(s.text), value: String(s.text), literal: resolveWord(s.value as Node | undefined, scope).literal, resolved: false });
    else if (s.type === "Redirect") redirect(s);
  }
  for (const m of marks) st.writes.push(m);
  if (!nameNode) {
    // an assignment-only statement: a top-level, unconditional one binds its names to literals
    if (!ctx.cond && !piped && !scope.dynamic) {
      for (const a of prefix) {
        if (a.type !== "Assignment") continue;
        const n = String(a.name);
        const v = resolveWord(a.value as Node | undefined, scope);
        if (v.literal && !v.value.includes("~") && scope.counts.get(n) === 1 && !/\+=|\[/.test(String(a.text).split("=")[0] + "=")) scope.bound.set(n, v.value);
      }
    }
    return;
  }
  const p = programAt(words.map(x => x.value));
  if (p === -1) refuse("a wrapper's flag may swallow the command word");
  owner.p = p;
  if (words.slice(0, p + 1).some(x => !x.literal)) refuse("a command word is not literal");
  const name = base(words[p].value);
  owner.name = name;
  if (NEVER.has(name)) refuse(`${name} changes how words are read`);
  for (const x of words.slice(0, p)) if (/^[A-Za-z_]\w*=/.test(x.value) && RISKY_NAME.test(x.value.split("=")[0])) refuse(`${x.value.split("=")[0]} is assigned`);
  st.clauses.push(owner);

  // a word with spaces is read as a line of its own (a close spelled inside one string), and a print is read as it formats
  const lits = words.slice(p + 1);
  for (const x of lits) if (x.literal && /\s/.test(x.value) && st.readClause(x.value).kind !== "none") refuse("a string word reads as a close");
  if (name === "printf" && lits.length && lits.every(x => x.literal)) {
    const args = lits.map(x => x.value).filter((x, k) => !(x === "-v" || (k > 0 && lits[k - 1].value === "-v")));
    if (args.length && st.readClause(formatPrintf(args[0], args.slice(1))).kind !== "none") refuse("a print formats to a close");
  }
  if (name === "echo" && lits.length && lits.every(x => x.literal) && st.readClause(lits.map(x => x.value).filter(x => !/^-[neE]+$/.test(x)).join(" ")).kind !== "none") refuse("an echo spells a close");

  // a clause that spells anything of a close (a gh word, the repo's own close script, a state word) is read by main's reader at its source text
  if (!READERS.has(name) && name !== "gh" && words.some(x => /github-op|issue-(?:update|close)|\bgh\b|\bclose\b|--state|\bstate\b/.test(x.text) || /github-op|\bgh\b|\bclose\b|\bstate\b/.test(x.value))) {
    if (st.readClause(words.map(quoted).join(" ")).kind !== "none") refuse("a clause that spells a close does not read none");
  }
  if (!READERS.has(name) && words.some(x => /issue-(?:update|close)/.test(x.value) || /issue-(?:update|close)/.test(x.text))) refuse("a clause names the repo's issue-update or issue-close");
  // rg --pre / --pre-glob runs its operand as a program: a runner of that file, although rg is a reader
  if (name === "rg") {
    for (let k = p + 1; k < words.length; k++) {
      const m = /^--pre(?:-glob)?(=.*)?$/.exec(words[k].value);
      if (!m) continue;
      const operand = m[1] !== undefined ? { ...words[k], value: m[1].slice(1) } : words[k + 1];
      if (!operand || !words[k].literal || !operand.literal) refuse("rg --pre takes an operand that is not literal");
      if (/^--pre-glob/.test(words[k].value)) continue;
      st.execs.push({ name: norm(operand.value), owner });
    }
  }
  // a heredoc or herestring on a gh clause's stdin is data the clause sends: read it before the gh return below
  const ghAt = words.findIndex((x, k) => k >= p && base(x.value) === "gh");
  if (ghAt !== -1) {
    for (const s of [...prefix, ...suffix]) {
      const body = s.type === "HereDoc" ? String((s.body as Node | undefined)?.text ?? "") : s.type === "HereString" ? String((s.target as Node | undefined)?.value ?? "") : null;
      if (body === null) continue;
      if (st.readClause(body).kind !== "none") refuse("a heredoc body on gh's stdin reads as a close");
      if (words.slice(ghAt).some(x => x.value === "-" || /^--(?:input|body-file)=-$/.test(x.value))) refuse("gh reads its stdin from a heredoc");
    }
  }
  const gi = ghAt;
  if (gi !== -1) {
    if (words.slice(gi).some(x => /^(?:alias|extension|extensions)$/.test(x.value))) refuse("a gh alias or extension runs what it defines");
    // main reads a bare `gh api` clause as none on its own (it reads a close through the whole line's variables), so a gh clause
    // with any word that is not literal, or an api/graphql clause, is never cleared on the clause's text alone
    const ghWords = words.slice(gi);
    if (ghWords.some(x => !x.literal)) refuse("a gh clause has a word that is not literal");
//    if (ghWords.slice(1).some(x => /^(?:api|graphql)$/.test(x.value))) refuse("a gh api clause is read through the line's variables");
    const text = ghWords.map(quoted).join(" ");
    if (st.readClause(text).kind !== "none") refuse("a gh clause does not read none");
    if (words.slice(0, p).some(x => x.value === "xargs") && words.slice(gi).some(x => x.value.includes("{}"))) { /* gh issue view {} reads none above */ }
    return;
  }

  // a heredoc or herestring body handed to a program that is not a pure reader is read as a line of its own
  for (const s of [...prefix, ...suffix]) {
    const body = s.type === "HereDoc" ? String((s.body as Node | undefined)?.text ?? "") : s.type === "HereString" ? String((s.target as Node | undefined)?.value ?? "") : null;
    if (body !== null && !READERS.has(name) && st.readClause(body).kind !== "none") refuse("a heredoc body reads as a close");
  }

  const xargs = words.slice(0, p).some(x => x.value === "xargs");
  const replacing = xargs && words.slice(0, p).some(x => /^(?:-I|-i|-J|--replace)/.test(x.value));
  if (replacing && words.slice(0, p + 1).some(x => x.value.includes("{}"))) refuse("xargs replaces the command word");
  if (replacing && words.some(x => /^(?:-c|--eval)$/.test(x.value))) refuse("xargs replaces text in a program");

  if (runsAsShell(words[p].value)) {
    if (replacing) refuse("xargs replaces text in a shell");
    if (ctx.deep || piped) refuse("a shell is run inside a substitution, group or pipe");
    handleRunner(owner, scope, st, depth);
    return;
  }
  if (name === "eval" || name === "source" || name === ".") {
    if (ctx.deep || piped) refuse(`${name} runs inside a substitution, group or pipe`);
    const rest = words.slice(p + 1);
    if (rest.length === 0 || rest.some(x => !x.literal)) refuse(`${name} takes a word that is not literal`);
    if (name === "eval") analyze(rest.map(x => x.value).join(" "), depth + 1, st);
    else {
      if (/^(?:\/dev\/|<\()/.test(rest[0].value)) refuse("source reads a stream");
      st.execs.push({ name: norm(rest[0].value), owner });
    }
    return;
  }
  if (name === "trap") {
    const rest = words.slice(p + 1).filter(x => !x.value.startsWith("-"));
    if (rest.length > 1 && (!rest[0].literal || (rest[0].value !== "" && rest[0].value !== "-"))) refuse("trap holds a program");
    return;
  }
  if (RUNS_ARGS.has(name) || name === "xargs") {
    for (const x of words.slice(p + 1)) {
      if (!x.literal) refuse(`${name} runs a word that is not literal`);
      if (runsAsShell(x.value)) refuse(`${name} runs a shell`);
      if (x.value.split(/\s+/).some(t => runsAsShell(t) || t === "eval")) refuse(`${name} runs a shell inside a string`);
    }
  }
  if (xargs) for (const x of words.slice(p)) if (runsAsShell(x.value) && x.value !== words[p].value) refuse("xargs runs a shell");

  // inline interpreter programs: rule 6. `dataOperands` are files the interpreter reads as data, never runs.
  const iname = name.replace(/\d+(?:\.\d+)*$/, "");
  const rest = words.slice(p + 1);
  const interp = INTERPRETERS.has(iname) || name === "make" || name === "bunx";
  let dataOperands = false;
  let inplace = false;
  if (INTERPRETERS.has(iname) && !["env", "bunx", "make", "npx", "npm", "pnpm", "yarn"].includes(iname)) {
    const isAwk = /^(?:awk|gawk|mawk|nawk)$/.test(iname);
    const isSed = iname === "sed";
    const isJq = iname === "jq";
    const isPerl = iname === "perl";
    const texts: string[] = [];
    let flagged = false;
    for (let k = 0; k < rest.length; k++) {
      const x = rest[k].value;
      if ((isAwk || isSed) && (x === "-f" || x === "--file" || /^-[A-Za-z]*f$/.test(x))) refuse(`${name} reads a script file`);
      if (isPerl && (/^-[Mm]/.test(x) || /^-[xXdD]/.test(x) || (/^-F./.test(x) && !/^-F(?:.|\/[^/]*\/)$/.test(x)))) refuse("perl loads code or reads code from a flag");
      if (isPerl && x === "-F") refuse("perl -F takes a separate code word");
      if ((isPerl || iname === "ruby" || isSed) && (/^-[A-Za-z0-9]*i/.test(x) || /^--in-place/.test(x))) inplace = true;
      if (isAwk && x === "-i") inplace = true;
      if (isSed && /^-[A-Za-z]*e$/.test(x) && rest[k + 1]) { texts.push(rest[k + 1].value); flagged = true; k++; continue; }
      if (!isAwk && !isSed && !isJq && (/^-[A-Za-z0-9]*[eEcpr]$/.test(x) || x === "--eval" || x === "--print")) {
        if (!rest[k + 1]) refuse(`${name} program is missing`);
        texts.push(rest[k + 1].value);
        flagged = true;
        k++;
      }
    }
    if (isPerl && !flagged) refuse("perl runs a script file");
    if (/^(?:python|ruby|node|nodejs|php|lua|deno)$/.test(iname) && !flagged && !rest.some(x => !x.value.startsWith("-"))) refuse(`${name} reads its program from stdin`);
    if ((isAwk || isSed || isJq) && !flagged) {
      const first = rest.find(x => !x.value.startsWith("-"));
      if (first) texts.push(first.value);
      flagged = true;
    }
    for (const t of texts) {
      const bad = isAwk ? PROGRAM_RUNS.test(t) || AWK_WRITES.test(t) : isSed ? SED_RUNS.test(t) : isJq ? false : PROGRAM_RUNS.test(t) || PERL_EVALS.test(t);
      if (bad || t.length > 800) refuse(`${name} program runs a command or writes a file`);
    }
    if (flagged && !isAwk && !isSed && !isJq && rest.some(x => !x.literal)) refuse(`${name} program takes an expansion`);
    dataOperands = flagged;
    if (isAwk || isSed || isJq) {
      // the first operand is the program text, not a file
      const progWord = texts[0];
      if (progWord !== undefined && !rest.some(x => /^-[A-Za-z]*e$/.test(x.value))) rest.splice(rest.findIndex(x => x.value === progWord), 1);
    }
  }

  // a program that runs a program named in one of its options, a file the tools find by themselves, or a script handed text it may run
  for (const x of words.slice(p + 1)) {
    if (!READERS.has(name) && (PROGRAM_OPTION.test(x.value) || PROGRAM_OPTION.test(x.text))) refuse("an option names a program to run");
    if (AUTO_FOUND.test(x.value) && !READERS.has(name)) refuse("the line names a file a tool finds by itself");
  }
  for (const m of st.writes) if (m.owner === owner && m.name !== null && AUTO_FOUND.test(m.name)) refuse("the line writes a file a tool finds by itself");
  if (interp && !INTERPRETER_FLAG_FREE.has(iname)) {
    const scriptRun = !rest.some(x => /^-[A-Za-z0-9]*[eEcpr]$/.test(x.value) || x.value === "--eval" || x.value === "--print") && rest.some(x => pathLike(x.value) && !x.value.startsWith("-"));
    if (scriptRun && (piped || ctx.deep)) refuse("a script runs in a pipe, substitution or group");
    if (scriptRun) for (const x of rest) if (!x.literal || (/\s/.test(x.value) && /[;|&\n`]|\$\(|\b(?:ba|z|da|k)?sh\b|\beval\b|\bgh\b/.test(x.value))) refuse("a script is handed text it may run");
  }
  // an expansion that spells a close, or an expansion handed to a program that may take an option from it
  for (const x of words.slice(p + 1)) if (!x.literal && /\bclose\b|\bgh\b|g''h/.test(x.text)) refuse("an expansion spells part of a close");
  if (!READERS.has(name) && name !== "gh" && words.slice(p + 1).some(x => !x.literal)) refuse("an expansion is handed to a program that may take an option or a file from it");
  // rule 5: what this clause may write and what it may execute
  if (READERS.has(name)) return;
  if (words[p].value.includes("/") || words[p].value.startsWith(".")) st.execs.push({ name: norm(words[p].value), owner });
  let scriptSeen = false;
  const pendingProgram = new Set<Word>();
  for (let k = 0; k < rest.length; k++) {
    const x = rest[k];
    const kv = /^-{0,2}[\w-]*=(.+)$/.exec(x.value);
    if (kv && x.literal) st.execs.push({ name: norm(kv[1]), owner });
    if (pendingProgram.has(x)) continue;
    if (!x.literal) {
      if (!x.value.startsWith("-") || x.value.includes("=")) st.writes.push({ name: null, owner });
      continue;
    }
    if (x.value.startsWith("-") || x.value === "" || /^\d+$/.test(x.value)) continue;
    const isScript = interp && !dataOperands && pathLike(x.value) && !scriptSeen;
    if (isScript) {
      scriptSeen = true;
      st.execs.push({ name: norm(x.value), owner });
      continue;
    }
    if (interp && !dataOperands && pathLike(x.value)) st.execs.push({ name: norm(x.value), owner });
    if (dataOperands && !inplace) continue;
    st.writes.push({ name: norm(kv ? kv[1] : x.value), owner });
  }
}

function walk(node: Node, scope: Scope, ctx: Ctx, piped: boolean, st: State, depth: number): void {
  switch (node.type) {
    case "Statement":
      walk(node.command as Node, scope, node.background ? { ...ctx, cond: true } : ctx, piped, st, depth);
      return;
    case "AndOr": {
      const cs = node.commands as Node[];
      cs.forEach((c, k) => walk(c, scope, k === 0 ? ctx : { ...ctx, cond: true }, false, st, depth));
      return;
    }
    case "Pipeline": {
      const cs = node.commands as Node[];
      const c2 = cs.length > 1 ? { ...ctx, cond: true } : ctx;
      cs.forEach((c, k) => walk(c, scope, c2, k > 0, st, depth));
      return;
    }
    case "Command":
      handleCommand(node, scope, ctx, piped, st, depth);
      forEachChild(node as never, ((c: Node) => { walk(c, scope, { cond: true, deep: true }, false, st, depth); }) as never);
      return;
    case "Function": {
      if (/\bgh\b|\bclose\b|github-op|issue-(?:update|close)/.test(String(node.text ?? scope.src))) refuse("a function body spells part of a close");
      const n = base(String((node.name as Node).value));
      if (READERS.has(n) || INTERPRETERS.has(n) || RUNS_ARGS.has(n) || runsAsShell(n) || ["gh", "tee", "cp", "mv", "eval", "source", "xargs", "env", "command", "nice", "nohup", "timeout", "sponge", "dd", "install", "ln", "sudo"].includes(n)) refuse(`a function is named ${n}`);
      scope.functions.add(n);
      walk(node.body as Node, scope, { cond: true, deep: true }, false, st, depth);
      return;
    }
    case "Redirected": {
      for (const r of (node.redirects as Node[] | undefined) ?? []) {
        const op = String(r.operator);
        if (!/^(?:>|>>|>\||&>|&>>|>&|<>)$/.test(op)) continue;
        const t = resolveWord(r.target as Node | undefined, scope);
        if (op === ">&" && /^(?:\d+|-)$/.test(t.text)) continue;
        if (t.literal && EXEMPT_TARGET.test(t.value)) continue;
        st.writes.push({ name: t.literal ? norm(t.value) : null, owner: null });
      }
      walk(node.command as Node, scope, ctx, piped, st, depth);
      return;
    }
    default: {
      const cond = node.type === "Script" || node.type === "CompoundList" ? ctx : { cond: true, deep: true };
      forEachChild(node as never, ((c: Node) => walk(c, scope, cond, false, st, depth)) as never);
    }
  }
}

function analyze(text: string, depth: number, st: State): void {
  if (depth > 4) refuse("a shell string is nested too deep");
  const script = parse(text) as unknown as Node;
  if (malformed(script)) refuse("the line does not parse clean");
  if (/(?:^|\s)#[^\n]*(?:\bgh\b|\bclose\b|github-op)/.test(text)) refuse("a comment spells part of a close");
  const { counts, dynamic } = countBindings(script, text);
  walk(script, { src: text, counts, dynamic, bound: new Map(), functions: new Set() }, { cond: false }, false, st, depth);
}

/** The reason the reader refuses a line, or null when it clears. For tests and the replay. */
export function closeFlowRefusal(command: string, readClause: ReadClause): string | null {
  const st: State = { clauses: [], writes: [], execs: [], readClause };
  try {
    analyze(command, 0, st);
  } catch (e) {
    return e instanceof Error ? e.message : "the reader failed";
  }
  for (const e of st.execs) {
    for (const w of st.writes) {
      if (e.owner !== null && w.owner !== null && e.owner === w.owner) {
        // its own redirect is not run by it, but an operand that is the written file or an expansion may name it
        if (w.name !== null && e.owner.words.slice(e.owner.p + 1).some(x => !x.literal || same(norm(x.value), w.name!))) return "a script is handed an expansion or the file its own redirect writes";
        continue;
      }
      const sameProgram = e.owner !== null && w.owner !== null && e.owner.name === w.owner.name && !runsAsShell(e.owner.name);
      // the same program writing and running is no excuse when the file it runs is the file it wrote
      if (sameProgram) {
        if (w.name !== null && e.name !== null && same(e.name, w.name)) return `a file the line writes is executed: ${w.name}`;
        continue;
      }
      if (w.name === null) return "a write whose name is unreadable, beside an executed file";
      if (e.name !== null && /^(?:\.{1,2}\/?|.*\/)$/.test(e.name)) return "a directory is run beside a file the line writes";
      // a script handed the written file as any operand may run it, and one handed an expansion may name it
      if (e.owner !== null && w.owner !== e.owner) {
        const home = (process.env.HOME ?? "").toLowerCase();
        const expand = (s: string): string => (home && /^~(?:\/|$)/.test(s) ? home + s.slice(1) : s);
        if (e.owner.words.slice(e.owner.p + 1).some(x => x.literal && expand(norm(x.value)).length >= 3 && w.name!.startsWith(expand(norm(x.value)).replace(/\/$/, "") + "/"))) return `a script is handed a folder holding the file the line writes: ${w.name}`;
        if (e.owner.words.slice(e.owner.p + 1).some(x => same(norm(x.value), w.name!))) return `a script is handed the file the line writes: ${w.name}`;
        if (e.owner.words.some(x => !x.literal)) return "a script is handed an expansion beside a file the line writes";
      }
      if (e.name !== null && same(e.name, w.name)) return `a file the line writes is executed: ${w.name}`;
    }
  }
  return null;
}

/** Whether `command`, which main's reader refused for reading text, provably runs no issue close. */
export function closeFlowClears(command: string, readClause: ReadClause): boolean {
  return closeFlowRefusal(command, readClause) === null;
}
