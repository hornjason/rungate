/**
 * #5092: IssueCloseGuard reads `<` and `>` inside `[[ ... ]]` as comparisons.
 *
 * `tokenizeShell` read the `<` of `[[ "$d" < "$today" ]] && echo ...` as an input
 * redirect, so the echo beside it looked like text feeding a shell and a
 * read-only loop was refused as running text built by printf or echo. Inside
 * `[[ ]]` the operators compare strings; a real redirect still refuses.
 *
 * Serves no criterion: lane goal 2's IssueCloseGuard over-refusal count.
 */
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { COMMENT_INVOCATION } from "../hooks/lib/comment-template";
import { parseCloseTarget } from "../hooks/lib/utils";

setDefaultTimeout(30_000);

const parse = (line: string) => parseCloseTarget(line, {} as NodeJS.ProcessEnv, COMMENT_INVOCATION.test(line));
const D = "$";
const BUILT = "text built by printf or echo";

const ISSUE_LINE =
  `today=$(date -u +%F); grep -E '^hornjason/fleetglass#' ~/.rungate/coord/holds | sed -E 's/^(hornjason\\/fleetglass#[0-9]+) .*until: (.*)$/\\1|\\2/' | while IFS='|' read item until; do case "$until" in "date "*) d=${D}{until#date }; [[ "$d" < "$today" || "$d" == "$today" ]] && echo "MET-DATE $item $until";; "closed "*) t=${D}{until#closed }; r=${D}{t%#*}; n=${D}{t#*#}; s=$(gh issue view $n -R $r --json state --jq .state 2>/dev/null); [ "$s" = CLOSED ] && echo "MET-CLOSED $item $until";; *) echo "OTHER $item $until";; esac; done 2>&1 | head -30`;

describe("#5092: < and > inside [[ ]] are comparisons", () => {
  test("1 the line Ops ran reads none", () => {
    expect(parse(ISSUE_LINE)).toEqual({ kind: "none" });
  });

  test.each([
    ["2 less-than then echo", `[[ "$a" < "$b" ]] && echo "x $a"`],
    ["3 greater-than then echo", `[[ "$a" > "$b" ]] && echo "x $a"`],
    ["4 in a case arm of a while loop", `while read a; do case "$a" in x*) [[ "$a" < "$t" ]] && echo "$a";; esac; done`],
    ["5 with || and ==", `[[ "$a" < "$b" || "$a" == "$b" ]] && echo "$a" | head -3`],
  ])("%s reads none", (_name, line) => {
    expect(parse(line)).toEqual({ kind: "none" });
  });

  test("6 a real redirect feeding a shell still refuses", () => {
    const r = parse(`echo 'gh issue close 5' > f; bash < f`);
    expect(r.kind).not.toBe("none");
  });

  test("7 a redirect after the [[ ]] still reads as a redirect", () => {
    const r = parse(`[[ "$a" < "$b" ]]; echo 'gh issue close 5' > f; bash < f`);
    expect(r.kind).not.toBe("none");
  });

  test("8 a command substitution building a close still refuses", () => {
    const r = parse(`bash -c "$(echo gh issue close 5)"`);
    expect(r.kind).not.toBe("none");
  });

  test("10 an operator glued to the closing ]] is outside the span: the close beside it reads as one", () => {
    for (const line of ["[[ a ]]&&gh issue close 5 --repo a/b", "[[ a<b ]]&&gh issue close 5 --repo a/b", "[[ a ]] &&gh issue close 5 --repo a/b"]) {
      expect(parse(line)).toEqual(parse("[[ a ]] && gh issue close 5 --repo a/b"));
    }
    expect(parse("[[ a ]] && gh issue close 5 --repo a/b").kind).toBe("one");
  });

  test("11 a [[ that is no command head opens no span, so its || stays a separator", () => {
    const r = parse(`echo [[ a || gh issue close 5 ]]`);
    expect(r.kind).toBe("ambiguous");
    expect((r as { reason: string }).reason).toContain("several arguments");
  });

  test("13 a redirect glued to the closing ]] ends the span, so the && or || after it is a separator", () => {
    expect(parse("[[ a ]]>f && gh issue close 5")).toEqual({ kind: "one", issue: "5" });
    expect(parse("[[ a ]]<f || gh issue close 5")).toEqual({ kind: "one", issue: "5" });
  });

  test("12 a here-string feeding a shell after [[ ]] still refuses", () => {
    expect(parse(`[[ x ]] && bash <<< 'gh issue close 5'`).kind).toBe("ambiguous");
  });

  test("9 the built-text refusal still names itself for a redirect-fed shell", () => {
    const r = parse(`echo 'gh issue close 5' > f; bash < f`);
    expect(r.kind).toBe("ambiguous");
    expect((r as { reason: string }).reason).toContain(BUILT);
  });
});
