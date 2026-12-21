/**
 * #5053: a read-only assignment from a substitution, right after a loop body's `do`
 * (or an `if`'s `then`/`else`), is read as the same assignment on its own.
 *
 * `onlyIdleAssignments` took the text after the last `;`, `|`, `&` or newline before `$(` as the
 * assignment's lead; inside a loop body that lead is `do h=`, which its name pattern did not match,
 * so a `while read` loop that assigned from `$(grep -c ...)` read `ambiguous`; and `wrappedCommands` read the assignment word as an expansion head
 * once `do` was stripped. A body that closes, or
 * whose substitution runs its input, still refuses.
 *
 * Serves no criterion: lane goal 2's IssueCloseGuard over-refusal count.
 */
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { parseCloseTarget } from "../hooks/lib/utils";

setDefaultTimeout(30_000);

const read = (line: string) => parseCloseTarget(line, {} as NodeJS.ProcessEnv).kind;

describe("#5053: a read-only assignment after `do`/`then`/`else` in a loop reads none", () => {
  test.each([
    `gh api x | while read n; do h=$(grep -c "$n" f); echo $h; done`,
    `cat f | while read n; do h=$(grep -c "$n" f); echo $h; done`,
    `while read n; do h=$(grep -c "$n" f); done < f`,
    `while read n; do h=$(grep -c "$n" f); echo "$h"; done < f`,
    `for n in 1 2; do h=$(grep -c "$n" f); echo $h; done`,
    `if true; then h=$(wc -l f); echo $h; fi`,
    `if true; then echo a; else h=$(wc -l f); echo $h; fi`,
    `h=$(grep -c "$n" f); echo $h`,
  ])("%s", line => {
    expect(read(line)).toBe("none");
  });
});

describe("#5053: a plain close beside a read-only assignment after `do`/`then` is still read, as one target", () => {
  test.each([
    `for n in 1; do h=$(grep -c x f); gh issue close 5 --repo a/b; done`,
    `if true; then h=$(grep -c x f); gh issue close 5 --repo a/b; fi`,
  ])("%s", line => {
    expect(parseCloseTarget(line, {} as NodeJS.ProcessEnv)).toEqual({ kind: "one", issue: "5", repo: "a/b" });
  });
});

describe("#5053: a loop body that closes, or whose substitution runs its input, still refuses", () => {
  test.each([
    `gh api x | while read n; do h=$(gh issue close $n); done`,
    `while read n; do h=$(bash -c "gh issue close $n"); done < f`,
    `while read n; do h=$(eval "gh issue close $n"); done < f`,
    `while read n; do h=$(echo "gh issue close $n" | sh); done < f`,
    `while read n; do $n; done < f; gh issue close $n`,
    `while read n; do h=$(grep -c "$n" f); gh issue close $n; done < f`,
    `while read n; do h=$(grep -c "$n" f); echo "$h" | sh; done < f`,
    `while read n; do h=$(echo "$n" | sh); done < f`,
    `if true; then h=$(sh -c "gh issue close $n"); fi`,
    `if true; then h=$(gh issue close 5); fi`,
    `while read n; do X=$V gh issue close $n; done < f`,
    `while read n; do h=$(echo x) $W gh issue close 5; done < f`,
    `while read n; do h=$(echo x) $W $n; done < f; gh issue close $n`,
  ])("%s", line => {
    expect(read(line)).toBe("ambiguous");
  });
});
