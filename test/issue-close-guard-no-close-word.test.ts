/**
 * #5313: IssueCloseGuard refused lines that cannot spell a close. 103 of 123 distinct refusals across 63 laptop sessions
 * in about 29 hours held no close word at all. `cannotSpellClose` (hooks/lib/utils.ts) passes a line before the four
 * ambiguity returns when (1) no `clos`, `fix` or `resolv` is on it (quotes, backslashes and expansions taken out), (2) it
 * builds no word from pieces, and (3) no expansion stands where something runs.
 *
 * The fixture is the screened public refusal file (one JSON object per line: `cmd`, `expect`, and `mainRefused`, whether
 * origin/main at the time of the card refused it). The still-refused cases are inline: each one a close the guard must
 * keep refusing (P-072). Serves no criterion: worker friction (IssueCloseGuard over-refusal), fleetglass Outcome 3.
 */
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cannotSpellClose, parseCloseTarget } from "../hooks/lib/utils";

setDefaultTimeout(30_000);

const kind = (line: string) => parseCloseTarget(line, {} as NodeJS.ProcessEnv, true).kind;

const rows: { cmd: string; expect: string; mainRefused: boolean }[] = readFileSync(
  join(import.meta.dir, "fixtures", "issue-close-guard-no-close-word.jsonl"), "utf8",
).split("\n").filter(Boolean).map(l => JSON.parse(l));

describe("#5313: a line that cannot spell a close reads none", () => {
  test("the fixture was read: every row, and the lines main refused", () => {
    expect(rows.length).toBeGreaterThanOrEqual(31);
    expect(rows.filter(r => r.mainRefused).length).toBeGreaterThanOrEqual(8);
  });

  test.each(rows.map((r, i) => [i, r.cmd.slice(0, 60).replace(/\n/g, " "), r] as const))("fixture row %i: %s", (_i, _label, r) => {
    expect(kind(r.cmd)).toBe("none");
  });
});

describe("#5313: a line that could spell a close is still refused", () => {
  test.each([
    ["a real close whose target is unreadable", "gh issue close $N -R o/r"],
    ["quotes spliced into the verb", 'gh issue cl""ose 5 -R o/r'],
    ["an escape spliced into the verb", "gh issue c\\lose 5 -R o/r"],
    ["a close built from two variables", "a=cl; b=ose; gh issue $a$b 5 -R o/r"],
    ["a close built by appending to a variable", "v=clo; v+=se; gh issue $v 5 -R o/r"],
    ["a close built by a substitution", "v=$(printf 'cl%s' ose); gh issue $v 5 -R o/r"],
    ["a close spelled by ANSI-C quoting pieces", "gh issue \$'cl'\$'ose' 5 -R o/r"],
    ["a close spelled by ANSI-C escapes", "\$'\\x67h' issue \$'\\143\\154\\157\\163\\145' 5 -R o/r"],
    ["a close split by a line continuation", "gh issue cl\\\nose 5 -R o/r"],
    ["a close split by a continuation inside quotes", "gh issue \"cl\\\nose\" 5 -R o/r"],
    ["a close spelled with a long unicode escape", "echo -e 'gh issue \\U00000063lose 5' | dd of=s.sh; bash s.sh"],
    ["a close spelled with a glob bracket", "gh issue [c]lose 5 -R o/r"],
    ["an expansion in the verb slot", "gh issue $V 5 -R o/r"],
    ["an expansion in the command head", "$G issue $V 5 -R o/r"],
    ["text piped to a shell", "echo $x | bash"],
    ["a substitution handed to a shell", 'bash -c "$(cat x)"'],
  ])("%s", (_label, command) => {
    expect(kind(command)).not.toBe("none");
  });

  // parseCloseTarget reads none for these on main as well (no gh close to find); what the new rule must do is not pass them.
  test.each([
    ["a pull request close whose target is unreadable", 'gh pr close "$(cat n)"'],
    ["a closing keyword in a pull request body", "gh pr create --title t --body 'Fixes #5'"],
    ["a closing keyword in a comment", "gh issue comment 5 --body 'Closes #6'"],
    ["a closing keyword spelled with a different word", "gh pr create --body 'Resolves #5'"],
    ["an expansion run by eval", 'eval "$x"'],
    ["an expansion run by bash -c", 'bash -c "$x"'],
    ["an expansion handed to a runner", "docker run img sh -c \"$x\""],
    ["a close spelled with spliced quotes", 'gh issue cl""ose 5'],
    ["a close word on the line", "gh issue close 5"],
  ])("cannotSpellClose does not pass %s", (_label, command) => {
    expect(cannotSpellClose(command)).toBe(false);
  });
});
