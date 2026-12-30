/**
 * #5405: `lib/close-flow.ts` refuses by default and clears a line only when it provably runs no issue close. Each row is one rule.
 * The close words are assembled, so this file's text is no close.
 */
import { describe, expect, test } from "bun:test";
import { closeFlowRefusal } from "../lib/close-flow";
import { parseCloseTarget } from "../hooks/lib/utils";

const G = "g" + "h";
const C = "clo" + "se";
const reason = (cmd: string) => closeFlowRefusal(cmd, t => parseCloseTarget(t, {} as NodeJS.ProcessEnv, false) as never);

describe("rows the reader clears", () => {
  test.each([
    ["a print to a data file, a script that is not it", `echo hi > a.txt; bash run.sh`],
    ["a print read by tail", `echo hi > a.txt; tail -2 a.txt`],
    ["echo of words", `echo $(date) done`],
  ])("%s", (_n, cmd) => {
    expect(reason(cmd)).toBeNull();
  });
});

describe("rows the reader refuses", () => {
  test.each([
    ["a written file run by bash", `printf '${G} issue ${C} 5' > r.sh; bash r.sh`],
    ["a print piped to a shell", `printf '${G} issue ${C} 5' | sh`],
    ["a stdin runner", `echo x | python3`],
    ["a script handed an expansion beside a write", `bash run.sh "$(cat x)" > x`],
    ["a script handed the file its own redirect writes", `bash run.sh x > x`],
    ["a gh alias", `gh alias import f; gh x`],
    ["the repo's issue-update tool", `bun x.ts issue-update --state closed --repo o/r --issue 5`],
    ["a gh clause with a non-literal word", `gh issue $V 5`],
    ["eval of a substitution", `eval "$(cat r.sh)"`],
    ["a wrapper flag that swallows the command word", `env -u ${G}`],
    ["a close inside a heredoc body a reader carries", `cat <<EOF\n$(${G} issue ${C} 5 -R a/b)\nEOF`],
    ["a close inside a herestring a reader carries", `cat <<< "$(${G} issue ${C} 5 -R a/b)"`],
    ["a close inside a redirect target", `cat < $(${G} issue ${C} 5 -R a/b)`],
  ])("%s", (_n, cmd) => {
    expect(reason(cmd)).not.toBeNull();
  });
});
