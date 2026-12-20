/**
 * #4958: IssueCloseGuard reads a `{ …; }` group as it reads the same group in parentheses.
 *
 * `runsBuiltText` stepped over a leading shell keyword only when the word was
 * not meta, and the tokenizer marks a bare `{` meta, so `{` stayed the head of
 * `{ echo a` and the line read as run text. A print in a piped or redirected
 * brace group was refused though it closed nothing. The fix steps over the
 * exact unquoted word `{`; a word that merely starts with `{` stays meta.
 *
 * Serves no criterion: lane goal 2's IssueCloseGuard over-refusal count.
 */
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { COMMENT_INVOCATION } from "../hooks/lib/comment-template";
import { parseCloseTarget } from "../hooks/lib/utils";

setDefaultTimeout(30_000);

// The way hooks/IssueCloseGuard.hook.ts calls it, with the hook's own comment pattern.
const read = (line: string) => parseCloseTarget(line, {} as NodeJS.ProcessEnv, COMMENT_INVOCATION.test(line)).kind;

describe("#4958: a print in a brace group that closes nothing reads none", () => {
  test.each([
    ["1 group redirected to a file", `mkdir -p /tmp/d && { printf '%s\\n\\n' "a paragraph"; cat /tmp/n.md; printf '\\n%s\\n' '<!-- marker -->'; } > /tmp/d/out.md; wc -c /tmp/d/out.md`],
    ["2 group written to a name built from a variable, beside mv", `f=/tmp/c.md; { printf 'Source: goal.\\n\\n'; cat $f; } > $f.new && mv $f.new $f && head -3 $f && bun /tmp/h.ts prep o/r $f --title "t" --label engine 2>&1 | tail -12`],
    ["3 read-only group after a test", `grep -rln 'x' /tmp/a 2>/dev/null | head -3; f=$(grep -rln 'x' /tmp/a 2>/dev/null | head -1); echo "$f"; [ -n "$f" ] && { wc -l < "$f"; echo "$f" | cut -c1-160 | head -5; }`],
    ["3b read-only group holding a print", `[ -n "$f" ] && { echo "$f" | wc -l; }`],
    ["4 group piped to sort", `cd /tmp/t && sysctl -n vm.loadavg && { cat /tmp/l.txt; printf '%s\\n' a b; ls /tmp/*.test.ts 2>/dev/null; } | sort -u > /tmp/files.txt`],
    ["5a group piped", `{ echo a; } | sort`],
    ["5b group piped, redirected", `{ echo a; cat /tmp/a.md; } | sort -u > /tmp/b.md`],
    ["5c group 2>&1 into tee", `{ echo a; kubectl config get-contexts; } 2>&1 | tee /tmp/l`],
    ["5d group to a variable-built name", `{ printf 'x\\n'; cat $f; } > $f.new && mv $f.new $f`],
  ])("%s", (_name, line) => {
    expect(read(line)).toBe("none");
  });
});

describe("#4958: a group whose print reaches a shell still reads ambiguous", () => {
  test.each([
    `{ echo 'gh issue close 5 -R o/r'; } | sh`,
    `{ printf 'gh issue close 5 -R o/r\\n'; } > /tmp/x.sh; bash /tmp/x.sh`,
    `{ echo x; } | $RUN`,
    `{ echo x; } | xargs sh -c`,
    `{ echo x; } | eval`,
    `{ echo gh issue close 5 -R o/r; } | source /dev/stdin`,
    `{ echo x; } > /tmp/s.sh; . /tmp/s.sh`,
    `printf 'gh issue close 5 -R o/r\\n' | sh`,
  ])("%s", line => {
    expect(read(line)).toBe("ambiguous");
  });
});
