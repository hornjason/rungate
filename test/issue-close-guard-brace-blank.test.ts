/**
 * #5079: IssueCloseGuard reads an unquoted `${ ... }` as one word, blanks included.
 *
 * `tokenizeShell` ended a word at every unquoted blank and kept no `${ ... }`
 * depth, so `k=${l%% *}` split into `k=${l%%` and `*}`. `*}` read as a command
 * head with a glob in it, `runsBuiltText` returned true at its last line, and a
 * line that closes nothing was refused as running text built by printf or echo.
 * The shell reads `${...}` as one word, so the tokenizer now does too.
 *
 * Serves no criterion: lane goal 2's IssueCloseGuard over-refusal count.
 */
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { COMMENT_INVOCATION } from "../hooks/lib/comment-template";
import { parseCloseTarget } from "../hooks/lib/utils";

setDefaultTimeout(30_000);

// The way hooks/IssueCloseGuard.hook.ts calls it, with the hook's own comment pattern.
const parse = (line: string) => parseCloseTarget(line, {} as NodeJS.ProcessEnv, COMMENT_INVOCATION.test(line));
const C = "gh issue close 5 --repo a/b";
const BUILT = "text built by printf or echo";
const OB = "${";

describe("#5079: a blank inside an unquoted ${ } no longer ends the word", () => {
  test.each([
    ["1 here-string and echo", `k=${OB}l%% *}; grep -o x <<<"$l"; echo "$k"`],
    ["2 single-percent, echo piped to grep", `k=${OB}l% *}; echo "$k" | grep -o x`],
    ["3 echo piped to wc", `k=${OB}l%% *}; echo "$k" | wc -l`],
  ])("%s reads none", (_name, line) => {
    expect(parse(line)).toEqual({ kind: "none" });
  });

  test("4 a close beside it no longer reaches the built-text refusal", () => {
    const r = parse(`k=${OB}l%% *}; echo "$k" | wc -l; ${C}`);
    // The substitution gate still reads it, as it reads the quoted spelling today.
    expect(r.kind).toBe("ambiguous");
    expect((r as { reason: string }).reason).not.toContain(BUILT);
    const quoted = parse(`k="${OB}l%% *}"; echo "$k" | wc -l; ${C}`);
    expect(r).toEqual(quoted);
  });

  test.each([
    ["5 no blank in the braces", `k=${OB}l%%x}; grep -o x <<<"$l"; echo "$k"`],
    ["6 blank last in the braces", `k=${OB}l#* }; echo "$k" | wc -l`],
    ["7 blank in a replacement", `k=${OB}l/ /_}; echo "$k" | wc -l`],
    ["8 quoted", `k="${OB}l%% *}"; echo "$k" | wc -l`],
    ["9 no second stage", `k=${OB}l%% *}; echo "$k"`],
  ])("%s keeps reading none", (_name, line) => {
    expect(parse(line)).toEqual({ kind: "none" });
  });

  test("nested braces are counted", () => {
    expect(parse(`k=${OB}l%%${OB}m} *}; echo "$k" | wc -l`)).toEqual({ kind: "none" });
  });

  test("an unclosed ${ keeps today's reading: it splits at the blank, so the built-text refusal stands", () => {
    const r = parse(`k=${OB}l%% *; echo "$k" | wc -l`);
    expect(r.kind).toBe("ambiguous");
    expect((r as { reason: string }).reason).toContain(BUILT);
  });

  test.each([
    ["a semicolon", `k=${OB}x:-a;b c}; echo "$k" | wc -l`],
    ["a pipe", `k=${OB}x:-a|b c}; echo "$k" | wc -l`],
    ["a single quote", `k=${OB}x:-'a b'}; echo "$k" | wc -l`],
  ])("a span holding %s is left to the character loop and reads none", (_name, line) => {
    expect(parse(line)).toEqual({ kind: "none" });
  });

  test("a span longer than the cap is left to the character loop, so a line of unclosed ${ stays fast", () => {
    const start = performance.now();
    parse("${a ".repeat(8000));
    expect(performance.now() - start).toBeLessThan(5_000);
  });
});

describe("#5079: what was refused stays refused", () => {
  test("a real glob command head still reads as run text", () => {
    const r = parse("*; echo x | sh");
    expect(r.kind).toBe("ambiguous");
  });

  test.each([
    ["a close spelled inside the span", "${x:-gh issue close 5}"],
    ["a substitution spelling a close inside the span", "${x:+$(gh issue close 5)}"],
    ["an unquoted eval of a span with a blank", "eval ${x:-a b}"],
  ])("%s stays refused", (_name, line) => {
    expect(parse(line).kind).toBe("ambiguous");
  });

  test("eval of a quoted expansion reads as it did", () => {
    expect(parse(`eval "${OB}x}"`)).toEqual({ kind: "none" });
  });

  test("a blank inside braces reads as the same line without one, close beside it and all", () => {
    const r = parse(`k=${OB}l%% *}; ${C}`);
    expect(r.kind).toBe("ambiguous");
    // #5441: a pure trim without a blank (`${l%%x}`) is no operator brace now, so the line the blank must read like is an operator form without one.
    expect(r).toEqual(parse(`k=${OB}l:-x}; ${C}`));
  });

  test.each([
    ["docker run -e FOO=${OB}BAR:-x y} img"],
    ["ssh ${OB}SSH_OPTS:- -q} host ls"],
    [`eval "k=${OB}l%% *}"`],
    [`bash -c "${OB}x%% *}"`],
  ])("a runner argument that holds a braced blank and closes nothing reads none: %s", line => {
    expect(parse(line)).toEqual({ kind: "none" });
  });

  test("a shell run on a script file with a braced-blank argument reads none", () => {
    expect(parse(`bash run.sh ${OB}v%% *}`)).toEqual({ kind: "none" });
  });

  test("a close spelled inside a braced blank under a runner is still refused", () => {
    expect(parse(`eval ${OB}x:-gh issue close 5 --repo a/b}`).kind).not.toBe("none");
  });
});
