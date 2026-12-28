/**
 * #5285: IssueCloseGuard refused lines that close nothing and call no gh.
 *
 * Two readings were too wide. `runsBuiltText` took an `echo` whose output only goes to a file
 * redirect (`echo "exit $?" >> out`) as text that a shell runs, and `inertBuiltText` then refused it
 * because it held an expansion. A `bash -c '…'` body that names no `gh` and no close word was
 * refused for the `$( )` it held. Both lines below are the ones the guard refused, byte for byte.
 * A line that pipes built text into a shell, or whose `bash -c` body names gh and a close word,
 * is still refused.
 *
 * Serves no criterion: worker friction (IssueCloseGuard over-refusal).
 */
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { parseCloseTarget } from "../hooks/lib/utils";

setDefaultTimeout(30_000);

const read = (line: string) => parseCloseTarget(line, {} as NodeJS.ProcessEnv, false).kind;

// Refusal 1, a relay lane, 2026-12-28.
const REFUSAL_1 =
  'BRIDGE_LIVE=1 bash ~/.claude/plugins/cache/fleetglass/fleetglass/0.0.50/src/bridge/relay-idle.sh nuc01-rungate ~/.rungate/coord/bridge-state/b147/relay-rg-5261r5.sh "relay b147 rungate round five ruling resume w560 when slot frees" > ~/.rungate/coord/bridge-state/b147/relay-rg-5261r5.out 2>&1; echo "exit $?" >> ~/.rungate/coord/bridge-state/b147/relay-rg-5261r5.out; tail -3 ~/.rungate/coord/bridge-state/b147/relay-rg-5261r5.out';

// Refusal 2, a builder lane: a `bash -c` body with `$( )` and no gh.
const REFUSAL_2 =
  "cd /tmp/fb448-2597 && bash -c 'source plugins/fleetglass/src/coordinator/battery-wait.sh --lib >/dev/null 2>&1 || true; type row_tests >/dev/null 2>&1 || { echo \"no row_tests\"; exit 1; }; echo \"reached: $(row_tests . . plugins/fleetglass/src/coordinator/dispatch.ts | grep -c dispatch-publish-resume)\"; echo \"tier1: $(ROW_TIER=direct row_tests . . plugins/fleetglass/src/coordinator/dispatch.ts | grep -c dispatch-publish-resume)\"'; head -30 plugins/fleetglass/src/coordinator/battery-wait.sh | grep -nE 'source|lib|BASH_SOURCE|exit' | head";

// Refusal 3, the relay lane's later line, in the issue's comment.
const REFUSAL_3 =
  'cd ~/.rungate/coord/bridge-state/b148 && BRIDGE_LIVE=1 bash ~/.claude/plugins/cache/fleetglass/fleetglass/0.0.51/src/bridge/relay-idle.sh nuc01-rungate ~/.rungate/coord/bridge-state/b148/relay-rg-rc1.sh "relay b148 rungate decisions option one cut rc one resume w558" > relay-rg-rc1.out 2>&1; echo "exit $?" >> relay-rg-rc1.out; tail -4 relay-rg-rc1.out';

describe("#5285: the refused lines close nothing", () => {
  test.each([
    ["refusal 1: an echo of $? appended to a file", REFUSAL_1],
    ["refusal 2: a bash -c body with $( ) and no gh", REFUSAL_2],
    ["refusal 3: the same echo-to-file after a cd", REFUSAL_3],
    ["an echo with an expansion, redirected to a file", 'echo "now $(date)" > out.txt'],
    ["a printf with an expansion, appended to a file", 'printf "%s\\n" "$HOME" >> out.txt; tail -1 out.txt'],
    ["a bash -c body with a substitution and no gh", "bash -c 'echo $(ls | wc -l)'"],
  ])("%s", (_label, line) => {
    expect(read(line)).toBe("none");
  });
});

describe("#5285: a line that can run a close is still refused", () => {
  test.each([
    ["printf piped to bash, spelling a close", "printf 'gh issue close 5' | bash"],
    ["an echo piped to sh, spelling a close", 'echo "gh issue close $N" | sh'],
    ["an echo to a file, then that file run", "echo 'gh issue close 5' > r.sh; bash r.sh"],
    ["a bash -c body naming gh and a close word, with a substitution", "bash -c 'gh issue close $(cat n)'"],
    ["refusal 2 with a close in place of the counting", REFUSAL_2.replace("grep -c dispatch-publish-resume)\"; echo \"tier1", "xargs gh issue close)\"; echo \"tier1")],
    ["an echo whose output reaches a shell by a redirect to a pipe", 'echo "gh issue close $N" | tee r | bash'],
  ])("%s", (_label, line) => {
    expect(read(line)).not.toBe("none");
  });
});
