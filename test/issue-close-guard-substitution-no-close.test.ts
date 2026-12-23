/**
 * #5207: a line that closes nothing is never refused for a command substitution it holds.
 *
 * `a=$(git diff x $(git merge-base x y) | awk '{print $1}')` was refused with "a command
 * substitution makes the target unreadable": a `$( )` inside an assigned `$( )` was read as
 * unreadable whatever it ran, and `awk` is no idle head, so the line never reached the
 * "no close anywhere" answer. A substitution that can only print a revision id (`git
 * merge-base` or `git rev-parse` on literal refs) is now read as a word. A close whose
 * target comes from a substitution is still refused.
 *
 * Serves no criterion: worker friction (IssueCloseGuard over-refusal).
 */
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { parseCloseTarget } from "../hooks/lib/utils";

setDefaultTimeout(30_000);

const read = (line: string) => parseCloseTarget(line, {} as NodeJS.ProcessEnv, false).kind;

// The line that was refused on 2026-12-23 (fleetglass ops266), verbatim.
const REFUSED_LINE =
  "cd ~/Projects/fleetglass && git fetch -q origin pull/2353/head:refs/ops266/pr2353 main 2>&1 | tail -1; git log -1 --format='%H %P' refs/ops266/pr2353; a=$(git diff 82bfee44 $(git merge-base 82bfee44 712f53df) -- . | wc -l); old=$(git diff $(git merge-base 82bfee44 origin/main) 82bfee44 | git patch-id --stable | awk '{print $1}'); new=$(git diff origin/main a079fdce | git patch-id --stable | awk '{print $1}'); echo \"old-net=$old new-net=$new\"";

describe("#5207: lines that close nothing read none", () => {
  test.each([
    ["the refused line", REFUSED_LINE],
    ["a reduction", 'a=$(git merge-base x y); echo "$a"'],
    ["a nested merge-base under awk", `old=$(git diff $(git merge-base a b) c | awk '{print $1}')`],
    ["a nested rev-parse under sed", "old=$(git log $(git rev-parse HEAD~1)..HEAD | sed s/a/b/)"],
    ["a nested merge-base under git diff, no assignment pipe", "a=$(git diff x $(git merge-base x y))"],
  ])("%s", (_label, line) => {
    expect(read(line)).toBe("none");
  });
});

describe("#5207: a substitution that can print more than a revision id stays ambiguous", () => {
  test.each([
    ["an option-shaped rev-parse argument", `old=$(git diff $(git rev-parse --flags x) c | awk 1)`],
    ["a merge-base argument that is an expansion", `old=$(git diff $(git merge-base "$A" b) c | awk 1)`],
    ["a nested cat feeding git diff under awk", `old=$(git diff $(cat opts) c | awk 1)`],
    ["a nested git config read feeding git diff under awk", `old=$(git diff $(git config diff.external) c | awk 1)`],
  ])("%s", (_label, line) => {
    expect(read(line)).toBe("ambiguous");
  });
});

describe("#5207: a revision id that is not one stays refused where it can be run", () => {
  test.each([
    ["rev-parse of close text under eval", "eval $(git rev-parse 'gh issue close 5')"],
    ["rev-parse of close text piped to sh", "x=$(git rev-parse 'gh issue close 5' | sh)"],
    ["rev-parse as the command head", "$(git rev-parse gh) issue close 5"],
    ["a nested rev-parse feeding xargs gh issue close", "x=$(git diff $(git rev-parse x) | xargs gh issue close)"],
    ["a close naming a revision substitution as its issue", "x=$(gh issue close $(git rev-parse 5) -R o/r | awk 1)"],
  ])("%s", (_label, line) => {
    expect(read(line)).toBe("ambiguous");
  });
});

describe("#5207: a revision substitution changes no close's reading", () => {
  // The guard reads `gh pr close` and a `gh api` state write as it always did; a nested revision substitution must read as its unnested twin, neither stricter nor looser.
  test.each([
    ["gh pr close", "x=$(gh pr close $(git rev-parse 5) | awk 1)", "x=$(gh pr close 5 | awk 1)"],
    ["gh issue close", "x=$(gh issue close $(git rev-parse 5) -R o/r | awk 1)", "x=$(gh issue close 5 -R o/r | awk 1)"],
  ])("%s", (_label, nested, plain) => {
    expect(read(nested)).toBe(read(plain));
  });
});

describe("#5207: a close built from a substitution is still refused", () => {
  test.each([
    ["the issue from merge-base", "gh issue close $(git merge-base x y) -R o/r"],
    ["the issue from a variable set by a substitution", "n=$(git rev-parse HEAD); gh issue close $n -R o/r"],
    ["a close beside a revision substitution", `a=$(git diff $(git merge-base x y) c | awk 1); gh issue close $(cat n) -R o/r`],
    ["a close in a substitution beside a revision one", `a=$(git merge-base x y); echo $(gh issue close 5 -R o/r)`],
  ])("%s", (_label, line) => {
    expect(read(line)).toBe("ambiguous");
  });
});
