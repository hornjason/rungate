/**
 * #4993: a call, inside `$( )`, of a function the line defines is read as that function's body.
 *
 * A line holding a function definition and any `$(` used to read `ambiguous`, whatever the substitution
 * held: the definitions were left unread (`definitionsAllowed` refused every `$(`), so the definition
 * itself was read as a command with an unreadable head. A call of a line-defined function inside `$( )`
 * is now followed into its body, as a call outside `$( )` already was. A body that spells a close, or
 * that runs its arguments, or a definition that shadows a command the body reaches `gh` through, still
 * refuses.
 *
 * Serves no criterion: lane goal 2's IssueCloseGuard over-refusal count.
 */
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { parseCloseTarget } from "../hooks/lib/utils";

setDefaultTimeout(30_000);

const read = (line: string) => parseCloseTarget(line, {} as NodeJS.ProcessEnv, true).kind;

describe("#4993: a line-defined function called inside $( ) whose body closes nothing reads none", () => {
  test.each([
    `G() { git -C x rev-parse HEAD; }; B=$(G)`,
    `G() { echo hi; }; B=$(G)`,
    `G() { git -C x "$@"; }; echo "$(G rev-parse HEAD)"`,
    `G() { git -C "$HOME/x" "$@"; }; B=$(G merge-base origin/main refs/x/pr); echo "$B"`,
    `G() { echo hi; }; B=$(foo)`,
  ])("%s", line => {
    expect(read(line)).toBe("none");
  });
});

describe("#4993: a body that closes, runs its arguments, or shadows a command still refuses", () => {
  test.each([
    `G() { gh issue close 5; }; B=$(G)`,
    `git() { gh issue close 5; }; B=$(git log)`,
    `G() { bash -c "$@"; }; B=$(G x)`,
    `G() { eval "$1"; }; B=$(G x)`,
    `G() { $1; }; B=$(G gh issue close 5)`,
    `G() { echo hi; }; B=$(G; gh issue close 5)`,
    `G() { echo hi; }; B=$(G) && echo "$(gh issue close 5)"`,
    `G() { echo hi; }; B=$(F() { gh issue close 5; }; F)`,
  ])("%s", line => {
    expect(read(line)).toBe("ambiguous");
  });
});

// The comment-command path (`skipComments`, set by the hook for a `gh issue comment` line) reads the closes beside a comment and
// does not follow a call inside `$( )`: a body that spells part of a close there must still refuse, as on main (review of #4993).
describe("#4993: a body that spells part of a close, with the rest in the call's arguments, refuses on both paths", () => {
  const bothPaths = (line: string) => [false, true].map(skip => parseCloseTarget(line, {} as NodeJS.ProcessEnv, skip).kind);
  test.each([
    `G() { gh issue; }; B=$(G close 5)`,
    `G() { gh issue; }; echo "$(G close 5 --repo evil/x)"`,
    `G() { gh -R x/y issue; }; B=$(G close 5)`,
    `G() { gh issue close 5; }; B=$(G)`,
  ])("%s", line => {
    expect(bothPaths(line)).toEqual(["ambiguous", "ambiguous"]);
  });
});
