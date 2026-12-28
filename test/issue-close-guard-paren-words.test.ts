/**
 * #5297: IssueCloseGuard refused lines that close nothing. Two readings were too wide.
 *
 * (1) A word with an unquoted `(` or `)` (`d(x y)`, `join(" ")`, a perl or jq program's call) is marked `meta`
 *     by the tokenizer, and the head tests of `commandMentionsClose` and `wrappedCommands` read a `meta` head as an
 *     expansion that could spell `gh`. `couldSpellCommandName` keeps that reading for `$`, a backtick, a glob, a
 *     brace, `~` and an extglob, and no longer for a plain parenthesis.
 * (2) `bun <script file> … '<text>'` handed a prose argument holding `echo` and `; bash` to `runsBuiltText`, as
 *     `bash run.sh '…'` already does not (#4945).
 *
 * The four lines below are the ones the guard refused, byte for byte, kept as files so no quote is re-escaped.
 * A line that could spell a close through an expansion, a glob or an extglob head is still refused.
 *
 * Serves no criterion: worker friction (IssueCloseGuard over-refusal).
 */
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseCloseTarget } from "../hooks/lib/utils";

setDefaultTimeout(30_000);

const read = (line: string) => parseCloseTarget(line, {} as NodeJS.ProcessEnv, false).kind;
const fixture = (n: number) => readFileSync(join(import.meta.dir, "fixtures", "issue-close-guard-paren-words", `refusal-${n}.txt`), "utf8");

describe("#5297: the refused lines close nothing", () => {
  test.each([
    ["refusal 1: a perl program whose text holds call-shaped words, in backticks and parentheses", fixture(1)],
    ["refusal 2: a jq program in --jq holding join(\" \") and a loop of gh api GETs", fixture(2)],
    ["refusal 3: an ops-desk append of a prose argument holding `echo` and `; bash`", fixture(3)],
    ["refusal 4: a heredoc body full of parenthesised words and an N=$(date) assignment", fixture(4)],
  ])("%s", (_label, line) => {
    expect(line.length).toBeGreaterThan(100);
    expect(read(line)).toBe("none");
  });

  test.each([
    ["a perl program holding a call in backticks", "perl -e 's/a/ `d(x y)` /' f"],
    ["a word that holds a call, as a wrapper's operand", "timeout 5 d(x y) arg"],
    ["bun <script> with prose that says echo and bash", "bun s.ts append --lane x 'echo the text; bash -n is clean'"],
  ])("%s", (_label, line) => {
    expect(read(line)).toBe("none");
  });
});

describe("#5297: a line that could spell a close is still refused", () => {
  test.each([
    ["a variable head", "$X issue close 5"],
    ["a substitution head", "$(echo gh) issue close 5"],
    ["a glob head with ?", "g? issue close 5"],
    ["a glob head with a class", "g[h] issue close 5"],
    ["an extglob head", "@(gh) issue close 5"],
    ["a head in braces", "{gh,x} issue close 5"],
    ["a variable verb after the noun", "gh issue $V 5"],
    ["a variable head in a subshell", "( $X issue close 5 )"],
    ["a close with a substituted number", "gh issue close $(cat n) --repo a/b"],
    ["a variable head behind a wrapper", "timeout 5 $G issue close 5"],
    ["a variable head behind a shell keyword", "do $G issue close 5"],
    // Only the head test of commandMentionsClose / wrappedCommands refuses these: the verb is not spelled, so nothing else reads a close in them.
    ["a variable head and a variable verb", "$G $V 23"],
    ["a variable head with gh's own flags", "$X 5 --repo o/r"],
    ["a glob head and a variable verb", "g? issue $V 5"],
    ["a class glob head with gh's own flags", "g[h] 5 --repo o/r"],
    ["an extglob head and a variable verb", "@(gh) issue $V 5"],
    ["a variable head behind a wrapper, verb unspelled", "timeout 5 $G issue $V 5"],
    ["an extglob head behind a wrapper", "timeout 5 @(gh) 5 --repo o/r"],
    ["a variable head behind a shell keyword, verb unspelled", "do $G $V 23"],
    ["a glob head behind a shell keyword", "do g? issue $V 5"],
    ["a brace head and a variable verb", "{gh,x} issue $V 5"],
    ["a tilde head and a variable verb", "~gh $V 5"],
    ["a comment-looking head and a variable verb", "#gh $V 5"],
    ["a negated extglob head", "!(gh) 5 --repo o/r"],
    ["a one-or-more extglob head", "+(gh) 5 --repo o/r"],
    ["a function definition head whose body runs an expansion", "f() { $G $V 5; }; f"],
    ["a `)` that closes a substitution, then an expansion head", "echo $(a | sort) $G $V 5"],
    ["a `)` that closes a substitution in an assignment, then an expansion head", "x=$(a | sort) $G $V 5"],
    ["bun <script> with a close spelled across a newline in its text", "bun s.ts append 'echo gh issue\nclose 5; bash'"],
    ["bun <script> behind a pipe", "echo x | bun s.ts append 'echo done; bash'"],
    ["bun <script> with an expansion argument beside the text", "bun s.ts append $A 'echo done; bash'"],
    ["bun <script> with a close in its text", "bun s.ts append 'gh issue close 5; echo done'"],
    ["bun <script> with prose that pipes to a shell", "bun s.ts append 'echo \"gh issue close 5\" | bash'"],
    ["bun <script> with a substitution in its text", "bun s.ts append 'echo $(cat n); bash'"],
    ["a paren head with a wrapper", "(sudo gh issue close 5)"],
    ["a process substitution holding a close", "cat <(gh issue close 5)"],
    ["printf piped to bash", "printf 'gh issue close 5' | bash"],
  ])("%s", (_label, line) => {
    expect(read(line)).toBe("ambiguous");
  });
});
