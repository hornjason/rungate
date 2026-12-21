/**
 * #5075: `onlyIdleAssignments` reads the words before and after each `$(` as the shell does.
 *
 * It used to cut the raw text before the `$(` at the last `;`, `|`, `&` or newline and match the rest
 * against a name pattern with three keywords written into it, so each lead shape the raw scan did not
 * know (`if`, `while`, `until`, `elif`, `!`, `{`, `(`, a case arm, a quoted earlier assignment, a second
 * assignment) refused a plain close that `idleReadLine` reads without trouble. Now the lead is read with
 * `tokenizeShell`, so a lead shape is read once.
 *
 * Serves no criterion: lane goal 2's IssueCloseGuard over-refusal reading.
 */
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { parseCloseTarget } from "../hooks/lib/utils";

setDefaultTimeout(30_000);

const C = "gh issue close 5 --repo a/b";
const one = { kind: "one", issue: "5", repo: "a/b" } as const;
const parse = (line: string) => parseCloseTarget(line, {} as NodeJS.ProcessEnv);

describe("#5075: a plain close beside an idle assignment reads one, whatever leads into the assignment", () => {
  test.each([
    `if h=$(wc -l f); then ${C}; fi`,
    `while h=$(wc -l f); do ${C}; break; done`,
    `if false; then :; elif h=$(wc -l f); then ${C}; fi`,
    `until h=$(wc -l f); do :; done; ${C}`,
    `! h=$(wc -l f); ${C}`,
    `{ h=$(wc -l f); }; ${C}`,
    `( h=$(wc -l f) ); ${C}`,
    `case $x in a) h=$(wc -l f);; esac; ${C}`,
    `case $x in a\\|b) h=$(wc -l f);; esac; ${C}`,
    `a=$(date) b=$(pwd); ${C}`,
    `x='a;b' h=$(wc -l f); ${C}`,
  ])("%s", line => {
    expect(parse(line)).toEqual(one);
  });

  test.each([
    `h=$(wc -l f); ${C}`,
    `if true; then h=$(grep -c x f); ${C}; fi`,
    `a=$(date) b=$(echo a b); ${C}`,
    `h="$(wc -l f)"; ${C}`,
  ])("kept: %s", line => {
    expect(parse(line)).toEqual(one);
  });

  test.each([
    `if h=$(wc -l f); then echo $h; fi`,
    `case $x in a) h=$(wc -l f);; esac`,
  ])("no close: %s", line => {
    expect(parse(line).kind).toBe("none");
  });
});

describe("#5075: still refused", () => {
  const W = "$W";
  test.each([
    `if h=$(gh issue close 5); then :; fi`,
    `if h=$(echo "gh issue close 5 --repo a/b" | sh); then :; fi`,
    `case $x in a) h=$(sh -c "gh issue close 5");; esac`,
    `case $x in a) h=$(wc -l f) ${W};; esac; ${C}`,
    `{ h=$(echo x); $h; }; ${C}`,
    `( h=$(echo x) ) | sh; ${C}`,
    `while h=$(wc -l f) ${W}; do ${C}; done`,
    `a=$(date) ${W}; ${C}`,
    `if PATH=$(pwd); then ${C}; fi`,
    `GH_REPO=$(cat f) h=$(wc -l f); gh issue close 5`,
    `( h=$(gh issue close 5) ); :`,
    `( h=$(echo x) ); $h; ${C}`,
    `{ h=$(echo x) $h; }; ${C}`,
    // The brace is stripped only before an assignment: a prefix command with a computed word stays a computed command.
    `h=$(cat f); { env $h; }; ${C}`,
    `h=$(cat f); { sudo $h; }; ${C}`,
    `h=$(cat f); { if $h; then :; fi; }; ${C}`,
    `if h=$(cat f); then $h; fi; ${C}`,
    `h=$(cat f); do $h; done; ${C}`,
    `h=$(cat f); then sh; fi; ${C}`,
  ])("%s", line => {
    expect(parse(line).kind).toBe("ambiguous");
  });

  test.each([
    // Held as before: a keyword-led command word, an export, a value with more text, a quoted name, an effective var beside it.
    `export h=$(wc -l f); ${C}`,
    `local h=$(wc -l f); ${C}`,
    `h=x$(wc -l f); ${C}`,
    `h=$(wc -l f)x; ${C}`,
    `h="$(wc -l f) y"; ${C}`,
    `"h="$(wc -l f); ${C}`,
    `echo "$(date)"; ${C}`,
    `GH_REPO=a/b h=$(wc -l f); ${C}`,
    `h=$(wc -l f) GH_REPO=a/b; ${C}`,
    `echo '$(date)'; ${C}`,
  ])("kept ambiguous: %s", line => {
    expect(parse(line).kind).toBe("ambiguous");
  });
});
