/**
 * #5062: a backtick or `${` inside single quotes is text to IssueCloseGuard's
 * indirection check and to `onlyIdleAssignments`: the shell runs nothing there.
 * A real substitution (unquoted, or inside double quotes) still refuses.
 *
 * Serves no criterion: lane goal 2's IssueCloseGuard over-refusal count.
 */
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { parseCloseTarget } from "../hooks/lib/utils";

setDefaultTimeout(30_000);

const read = (line: string) => parseCloseTarget(line, {} as NodeJS.ProcessEnv).kind;

describe("#5062: a backtick or ${ inside single quotes is text, so a line that closes nothing reads none", () => {
  test.each([
    "V='a `b` c'",
    "V='a `b` c'; echo \"$V\"",
    "V='a `b` c'; bun x.ts \"$V\"",
    "V='x ${y}'",
    "V='x ${y}'; bun x.ts \"$V\"",
    "echo 'a `b` c'",
    "bun x.ts 'a `b` c'",
    "V='a b c'; bun x.ts \"$V\"",
  ])("%s", line => {
    expect(read(line)).toBe("none");
  });
});

describe("#5062: a real substitution still reads as one, and a close beside it is still refused", () => {
  test.each([
    "V=\"a `gh issue close 5` c\"",
    "`gh issue close 5`",
    "V=\"x ${y}\"; gh issue close $V",
    "V='a `b` c'; `gh issue close 5`",
    "V='a `b` c'; gh issue close $V",
    "V='x ${y}'; V2=\"$(gh issue close 5)\"",
    "V=\"a `b` c\"; gh issue close $V",
    "V='a' `b`; gh issue close 5 --repo a/b",
  ])("%s", line => {
    expect(read(line)).toBe("ambiguous");
  });
});

describe("#5062: a plain close beside a single-quoted backtick or ${ is still read, as one target", () => {
  test.each([
    "V='a `b` c'; gh issue close 5 --repo a/b",
    "V='x ${y}'; gh issue close 5 --repo a/b",
    "V='x `y`'; echo \"$V\"; gh issue close 5 --repo a/b",
    "X=$(date); V='x `y`'; gh issue close 5 -R a/b",
    "echo 'a `b`'; gh issue close 5 -R a/b",
  ])("%s", line => {
    expect(parseCloseTarget(line, {} as NodeJS.ProcessEnv)).toEqual({ kind: "one", issue: "5", repo: "a/b" });
  });
});

describe("#5062: a real backtick assignment beside a close still refuses", () => {
  test.each([
    "V=\"a `b` c\"; gh issue close 5 --repo a/b",
    "V=`b`; gh issue close 5 --repo a/b",
    "V=x`b`y; gh issue close 5 -R a/b",
  ])("%s", line => {
    expect(read(line)).toBe("ambiguous");
  });
});

describe("#5062: what a single-quoted span hands to a shell, or a line the quote walk cannot read, still refuses", () => {
  test.each([
    "bash -c 'V=`gh issue close 5`'",
    "bash -c 'gh issue close `echo 5` --repo a/b'",
    "bash -c 'x=${y}; gh issue close $y --repo a/b'",
    "bash -c 'V=$(gh issue close 5)'",
    "V='a'`gh issue close 5`",
    "V='a'; echo it's; `gh issue close 5`",
    "# it's\n`gh issue close 5`; echo 'x",
    "echo \"it's\"; `gh issue close 5 -R a/b`; echo 'z'",
    "echo $'a\\'' ; `gh issue close 5`; echo '",
  ])("%s", line => {
    expect(read(line)).toBe("ambiguous");
  });
});

describe("#5062: a single-quoted backtick on a line that runs text through a shell or interpreter still refuses", () => {
  test.each([
    "V='gh issue close `echo 5` -R a/b'; sh -c \"$V\"",
    "V='gh issue close `echo 5` -R a/b'; eval \"$V\"",
    "perl -e 'system(\"gh issue close `echo 5` -R a/b\")'",
    "python3 -c 'import os; os.system(\"gh issue close ${n} -R a/b\")'",
    "git config alias.x '!gh issue close `echo 5` -R a/b'; git x",
  ])("%s", line => {
    expect(read(line)).toBe("ambiguous");
  });
});
