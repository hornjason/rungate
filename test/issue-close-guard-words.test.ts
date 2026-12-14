/**
 * #4617: a command that spells no issue verb reads as `none`, whatever its
 * quoted arguments expand.
 *
 * PR #4131 (#4121) read every multi-word argument as a command of its own, so
 * `"$(date -u +%H:%MZ) hello world"` read as `gh <expansion> ...` and the
 * guard refused ordinary commands in every session on the machine. These rows
 * are what its re-land must keep passing. Close-spelling cases live with the
 * re-land (#4121); none are here, so nothing in this file spells an issue verb.
 */
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { parseCloseTarget } from "../hooks/lib/utils";

setDefaultTimeout(30_000);

const env = {} as NodeJS.ProcessEnv;
const STAMP = "$(date -u +%H:%MZ)";

describe("#4617: no issue verb in the words, so the guard steps aside", () => {
  test.each([
    ["echo with a quoted substitution", `echo "${STAMP} hello world"`],
    ["printf redirected to a file", `printf '%s\\n' "${STAMP} started" > /tmp/x.md`],
    ["a heredoc whose text holds a --body with a substitution, then bun on the file",
      `cat > /tmp/p.sh <<'EOF'\ngh issue comment 5 --body "${STAMP} y"\nEOF\nbun /tmp/p.sh`],
    ["cat piped to a jq program with escaped quotes", `cat /tmp/x.json | jq '.items[] | select(.name == \\"a b\\")'`],
    ["a read-only pr view with a --jq program", `gh pr view 12 --repo a/b --json title,body --jq '.title + " " + (.body | length | tostring)'`],
    ["a read-only api read with a --jq program", `gh api repos/a/b/issues/5/comments --jq '.[] | .user.login + " " + .body'`],
    ["a double-quoted sed substitution holding a date expansion", `sed -i '' "s/__X__/${STAMP}/" /tmp/file.md`],
    ["perl -pi with strftime inside single quotes", `perl -pi -e 's/__X__/strftime("%H:%MZ", gmtime)/e' /tmp/file.md`],
  ])("%s", (_label, command) => {
    expect(parseCloseTarget(command, env)).toEqual({ kind: "none" });
  });
});
