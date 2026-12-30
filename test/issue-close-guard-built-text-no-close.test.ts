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
    expect(read(line)).toBe("ambiguous");
  });
});

// Found by the pre-PR review: a quiet-looking body may still build text and run it, each spelling the close in hex.
const HEX = String.raw`\x67h issue cl\x6fse 5 --repo a/b`;

describe("#5285: a bash -c body that builds a close and runs it is still refused", () => {
  test.each([
    ["sourcing a process substitution", `bash -c '. <(printf "${HEX}")'`],
    ["source of a process substitution under sh", `sh -c 'source <(printf "${HEX}")'`],
    ["a print piped into a source of stdin", `bash -c 'printf "${HEX}" | . /dev/stdin'`],
    ["a write then a source, all inside the body", `bash -c 'printf "${HEX}\\n" > /tmp/x; . /tmp/x'`],
    ["a program built by a substitution", `bash -c 'p=$(printf "\\x67h"); $p issue cl\\x6fse 5'`],
  ])("%s", (_label, line) => {
    expect(read(line)).toBe("ambiguous");
  });

  test("a body that sources a library and prints expansions in double quotes still reads none", () => {
    expect(read(`bash -c 'source lib.sh >/dev/null 2>&1 || true; echo "n: $(count x | wc -l)"'`)).toBe("none");
  });
});

describe("#5285: a home path is one folder spelled two ways", () => {
  const home = process.env.HOME ?? "";
  test("a script given the folder the print wrote to, spelled with ~, can run what it finds there", () => {
    expect(read(`echo "$P" > ${home}/a/r.sh; bash run.sh ~/a`)).toBe("ambiguous");
  });
  test("a plain read of the file a print appended to, by its ~ path, runs nothing", () => {
    expect(read('echo "exit $?" >> ~/a/o.out; cat ~/a/o.out')).toBe("none");
  });
});

describe("#5285 review: holes the first cut opened stay refused", () => {
  test("a printing bash -c body whose stdout is redirected then run", () => {
    expect(read(`bash -c 'printf "%s%s issue c%s%sse 5" g h l o' > x.sh; sh x.sh`)).not.toBe("none");
  });
  test("a trap inside the body", () => {
    expect(read(`bash -c 'trap "$(printf g%sh)" EXIT'`)).not.toBe("none");
  });
  test("a backtick-substituted program name", () => {
    expect(read("bash -c '`printf g%sh` issue c`printf l%sose` 5'")).not.toBe("none");
  });
  test("a print into a ~ folder named by another statement is seen as named", () => {
    expect(read("printf 'gh issue close 5' > ~/d/cfg; cat ~/d/cfg; run-tool ~/d")).not.toBe("none");
  });
});

// #5394: two lines the Ops lane had refused, byte for byte from the issue. Neither runs gh or the text it builds.
const NOTES_HEREDOC = `cat ~/.rungate/coord/helm; echo; cat >> ~/.rungate/coord/tmp/ops363-notes.md <<EOF
- $(date -u +%H:%MZ) 2026-12-30 coord-ops-374, nuc01-rungate-156 frictions via Bridge-170: (1) global perl substitution hit an unrelated test, 3rd repeat (nuc-w611 on rungate #5386, caught by review; earlier nuc-w589, nuc-w603-shepherd); cost unmeasured; sent to the helm as a role-file card (worker template: multi-line or multi-file edits go through the Edit tool, no global perl -pi). prose; consumer: yes, any fleet whose workers edit by perl -pi; ships: plugin. (2) count 1: bun's --bail stops at the first failing test, not the first failing suite as rungate #5386's text said. prose; consumer: unknown; ships: local only.
- $(date -u +%H:%MZ) 2026-12-30 coord-ops-374 review finding (aCC #3469 FU2, count 1, no cost): approve-on-green's settle reads a JSON null field as the string "null", passes the -z guard, and exits 0 ("Nothing to merge") instead of UNMEASURED exit 1; fails closed. code (approve-on-green.yml settle); consumer: no; ships: local only.
EOF
tail -c 200 ~/.rungate/coord/tmp/ops363-notes.md`;

const LINE_LOG = `K=~/.claude/plugins/cache/fleetglass/fleetglass/0.0.55/src; cd /tmp && bun $K/steward/ops-desk.ts line 'Ops coord-ops-374 @@NOW@@: HOLD-DUE fleetglass#2702 lifted (lane.ts unhold; #2702 closed by PR #2703 at 04:37Z). GUARD refusals (5c, line-log citation, not filed): IssueCloseGuard refused 3 Ops-374 Bash lines that close nothing: a shell function wrapping gh api reads ("a command substitution makes the target unreadable"), an \`ls $(eval echo <path>)\` ("text built by printf or echo is run by this line"), and a ledger append by heredoc with a $(date) substitution (same text). Each was rewritten readable, with the same action. builder-fleet-488 got the command-substitution text too. This is the rungate #5384 family (PR #5391 merged 04:07Z, not yet in the laptop install?): read again after the next rungate pin, before any new filing.' 2>&1 | tail -1`;

describe("#5394: a single-quoted argument's text and a heredoc appended to a file are data", () => {
  test.each([
    ["refused line 1: an unquoted heredoc with $(date) appended to a notes file", NOTES_HEREDOC],
    ["refused line 2: a single-quoted script argument that quotes an eval of echo", LINE_LOG],
    ["the same heredoc with the time typed in place of the $(date)", NOTES_HEREDOC.replaceAll("$(date -u +%H:%MZ)", "04:21Z")],
    ["a single-quoted script argument with a plain note", "bun /tmp/x.ts line 'Ops: #2702 closed by PR #2703; a plain note'"],
    ["a single-quoted script argument quoting an eval of echo", "bun /tmp/x.ts line 'Ops: #2702 closed by PR #2703; an ls $(eval echo <path>) was refused'"],
  ])("%s", (_label, line) => {
    expect(read(line)).toBe("none");
  });

  test.each([
    ["an eval of echo-built text, then its use", "O=$(eval echo ~/x.md); ls -la $O"],
    ["a heredoc appended to a file that the same line runs with a shell", "cat >> r.sh <<EOF\ngh issue close $(date +%d)\nEOF\nbash r.sh"],
    ["a heredoc appended to a file that the same line sources, spelling a close", "cat >> r.sh <<EOF\ngh issue close $(date +%d)\nEOF\n. r.sh"],
    ["a single-quoted argument given to a shell as its script, naming gh and a close", "bash -c 'gh issue close $(cat n)'"],
    ["an idle heredoc substitution after a PATH assignment (date would run from it)", "PATH=/tmp/evil:/usr/bin; echo; cat >> f <<EOF\n- $(date +%H)\nEOF\nbash f"],
    ["an idle heredoc body, then a shell run on the file", "echo; cat >> ~/f <<EOF\n$(date)\nEOF\nbash ~/f"],
    ["an idle heredoc body, then sort running a program on the file", "cat >> /tmp/n.md <<EOF\n$(date +'x')\nEOF\nsort -S 1 --compress-program=sh /tmp/n.md"],
    ["an idle heredoc body written to a gh alias file, then gh", "echo; cat >> ~/f <<EOF\n$(date)\nEOF\ngh alias import ~/f; gh x"],
    ["an idle heredoc body, then a command after an assignment", "echo; cat >> ~/f <<EOF\n$(date)\nEOF\nX=1 tail ~/f"],
    ["a bun script argument whose text heads a statement with a shell", "bun s.ts append 'echo $(cat n); bash'"],
    ["a single-quoted argument given to eval","eval 'gh issue close $(cat n)'"],
  ])("%s stays refused", (_label, line) => {
    expect(read(line)).not.toBe("none");
  });
});
