/**
 * #4959: `gh issue comment "$(cat <file>)" …` reads as the same comment with a typed number.
 *
 * The fleet's start brief prints its line-log comment that way. A body that holds the word `close` (an
 * `open-close.ts` path) made the guard refuse it as an unreadable close, though it closes nothing.
 *
 * Each line is read the way the hook reads it: `parseCloseTarget(line, env, COMMENT_INVOCATION.test(line))`.
 * A row read with a fixed `true` would hide this bug, because the failing test is the hook's own match.
 */
import { describe, expect, test } from "bun:test";
import { COMMENT_INVOCATION, commentTemplateViolation } from "../hooks/lib/comment-template";
import { parseCloseTarget } from "../hooks/lib/utils";

const read = (line: string) => parseCloseTarget(line, {} as NodeJS.ProcessEnv, COMMENT_INVOCATION.test(line));

describe("#4959: a number read from a file reads as a typed number", () => {
  test.each([
    [
      "the start line",
      `env -u GH_TOKEN gh issue comment "$(cat ~/.rungate/coord/line-log)" -R o/r --body "start ($(date -u +%H:%MZ) $(date -u +%F)). First: x, then the order file's next item (open-close.ts misread fix)."`,
    ],
    [
      "the handoff line",
      `env -u GH_TOKEN gh issue comment "$(cat ~/.rungate/coord/line-log)" -R o/r --body "handoff ($(date -u +%H:%MZ) $(date -u +%F)). Done: x in open-close.ts"`,
    ],
    ["the smallest line", `gh issue comment "$(cat /tmp/line-log)" -R o/r --body "see open-close.ts"`],
  ])("%s reads none", (_label, line) => {
    expect(COMMENT_INVOCATION.test(line)).toBe(true);
    expect(read(line)).toEqual({ kind: "none" });
    // The typed-number spelling of the same line reads the same.
    expect(read(line.replace(/"\$\(cat [^)]*\)"/, "5"))).toEqual({ kind: "none" });
  });

  test("the template rules read it as they read a typed-number comment", () => {
    const body = `gh issue comment "$(cat /tmp/n)" -R o/r --body "ok"`;
    expect(commentTemplateViolation(body)).toEqual(commentTemplateViolation(body.replace(/"\$\(cat [^)]*\)"/, "5")));
  });
});

describe("#4959: nothing else about the line is let through", () => {
  test.each([
    ["a close beside it (the guard may read it as one, or refuse it)", `gh issue comment "$(cat /tmp/n)" -R o/r --body "x" && gh issue close 6 -R o/r`],
    ["a close in the number's own substitution", `gh issue comment "$(gh issue close 5 -R o/r)" -R o/r --body "x"`],
    ["a close in the body's substitution", `gh issue comment "$(cat /tmp/n)" -R o/r --body "$(gh issue close 6 -R o/r)"`],
    ["a variable head beside it", `gh issue comment "$(cat /tmp/n)" -R o/r --body "x"; $G issue close 6`],
    ["a variable path", `gh issue comment "$(cat $F)" -R o/r --body "close"`],
    ["an unquoted substitution", `gh issue comment $(cat /tmp/n) -R o/r --body "close"`],
    ["another reader", `gh issue comment "$(head -1 /tmp/n)" -R o/r --body "close"`],
    ["a path with a glob", `gh issue comment "$(cat /tmp/n*)" -R o/r --body "close"`],
    ["a path with a space", `gh issue comment "$(cat /tmp/n /etc/x)" -R o/r --body "close"`],
    ["a substitution inside the path", `gh issue comment "$(cat $(gh issue close 5 -R o/r))" -R o/r --body "x"`],
    ["a number that is not the word after comment", `gh issue comment 5 "$(cat /tmp/n)" -R o/r --body "close"`],
  ])("%s never reads none", (_label, line) => {
    expect(read(line).kind).not.toBe("none");
  });
});
