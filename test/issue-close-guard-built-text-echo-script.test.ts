/**
 * #5384: IssueCloseGuard refused two lines that close nothing and run no built text:
 *  1. an echo/printf whose quoted data holds a `$( )`, only appended to a file, beside a `bash` run of a different literal script;
 *  2. an echo/printf of an expansion inside a quoted heredoc handed to `ssh … 'bash -s'` (a literal script).
 * Text a shell really runs (a pipe, an eval, `bash -c "$( … )"`, the file the print wrote) is still refused.
 *
 * Serves no criterion: worker friction (IssueCloseGuard over-refusal).
 */
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { parseCloseTarget, runsBuiltText } from "../hooks/lib/utils";

setDefaultTimeout(30_000);

const read = (line: string) => parseCloseTarget(line, {} as NodeJS.ProcessEnv, false).kind;

// Byte for byte from the issue.
const REFUSAL_1 = "echo \"$(date -u +%H:%MZ) forwarded fg-176 outbound 587 (Ops review ask fleetglass #2701 at 94fc04e6, gh-checked green) to Ops-369.\" >> ~/.rungate/coord/bridge-state/b169/notes.md; BRIDGE_LIVE=1 BRIDGE_ROUNDS=25 bash ~/.claude/plugins/cache/fleetglass/fleetglass/0.0.55/src/bridge/outbound-watch.sh";

const REFUSAL_2 = "date -u +%H:%MZ; ssh -o ConnectTimeout=10 nuc01 'sudo -n -u agent bash -s' <<'EOF' 2>&1 | head -8\nfor id in 97543378 789253da; do f=$(ls -t ~/.claude/projects/*/${id}*.jsonl | head -1); echo \"$id last=$(tail -1 \"$f\" | jq -r '.timestamp // empty' 2>/dev/null) mtime=$(date -u -r \"$f\" +%H:%M:%SZ) lines=$(wc -l < \"$f\")\"; done\npgrep -c -f 'claude' 2>/dev/null\nEOF";

const REFUSAL_3 = "P=~/.claude/projects/-Users-jhorn--rungate-launch; ids() { jq -r 'select(.type==\"user\") | .message.content[]? | select(.type==\"tool_result\") | select((.content | if type==\"array\" then (map(.text // \"\") | join(\" \")) else tostring end) | test(\"Cannot vet this close\")) | .tool_use_id' \"$1\"; }; S=\"\"; for f in cbccea94-33cf-4dbe-8cbc-5ffa03df1417 3d599340-d792-462f-be39-63ba56a19c3c 61ea24cd-616d-4614-a7bc-2a3acf25040e; do for i in $(ids $P/$f.jsonl); do S=\"$S $P/$f.jsonl:$i\"; done; done; echo \"$S\" | wc -w; bash /tmp/ops370-tmp/guard-replay.sh $S";

describe("#5384: a print whose data only goes to a file closes nothing, beside a shell run of another script", () => {
  test.each([
    ["refusal 1, byte for byte", REFUSAL_1],
    ["refusal 2, byte for byte", REFUSAL_2],
    ["echo with a substitution appended, then bash of another script", `echo "$(date -u +%H:%MZ) forwarded" >> /tmp/n.md; bash /tmp/w.sh`],
    ["printf with a substitution appended, then bash of another script", `printf '%s\\n' "$(date -u +%H:%MZ) forwarded" >> /tmp/n.md; bash /tmp/w.sh`],
    ["an echo with a variable in its data, then bash of another script", `echo "$HOME forwarded" >> /tmp/n.md; bash /tmp/w.sh`],
    ["control: plain words", `echo "plain words" >> /tmp/n.md; bash /tmp/w.sh`],
    ["control: no shell run", `echo "$(date -u +%H:%MZ) forwarded" >> /tmp/n.md`],
    ["control: bun run of another script", `echo "$(date -u +%H:%MZ) forwarded" >> /tmp/n.md; bun /tmp/w.ts`],
    ["a quoted heredoc to ssh bash -s, a loop echoing a variable", "ssh nuc01 'bash -s' <<'EOF'\nfor id in a b; do echo \"$id\"; done\nEOF"],
    ["a quoted heredoc to ssh bash -s, an echo with a substitution", "ssh nuc01 'bash -s' <<'EOF'\necho \"a $(date -u +%H:%MZ)\"\nEOF"],
    ["control: a quoted heredoc to ssh bash -s, plain echo", "ssh nuc01 'bash -s' <<'EOF'\necho \"a b\"\nEOF"],
    ["control: a quoted heredoc to ssh bash -s, a plain assignment and wc", "ssh nuc01 'bash -s' <<'EOF'\nf=$(ls /tmp | head -1); wc -l \"$f\"\nEOF"],
  ])("%s", (_label, line) => {
    expect(read(line)).toBe("none");
  });
});

describe("#5384: text a shell really runs is still refused", () => {
  test.each([
    ["echo piped to bash", `echo "gh issue close 5 -R o/r" | bash`],
    ["bash -c of an echo substitution", `bash -c "$(echo gh issue close 5 -R o/r)"`],
    ["eval of a printf substitution", `eval "$(printf 'gh issue close %s -R o/r' 5)"`],
    ["a substitution in the data runs a shell, beside a script run", `echo "$(bash x.sh) y" >> /tmp/n.md; bash /tmp/w.sh`],
    ["the shell runs the file the print wrote", `echo "$(date) gh issue close 5 -R o/r" > /tmp/x.sh; bash /tmp/x.sh`],
    ["the shell runs the file the print appended to, with data of a substitution", `echo "$(date) x" >> /tmp/x.sh; bash /tmp/x.sh`],
    ["a print piped to a shell inside a quoted ssh heredoc", "ssh nuc01 'bash -s' <<'EOF'\necho \"gh issue close $n -R o/r\" | bash\nEOF"],
    ["a print into a file the heredoc body then runs", "ssh nuc01 'bash -s' <<'EOF'\necho \"gh issue close $n -R o/r\" > /tmp/x.sh; bash /tmp/x.sh\nEOF"],
    ["an eval of a print inside a quoted ssh heredoc", "ssh nuc01 'bash -s' <<'EOF'\neval \"$(echo gh issue close 5 -R o/r)\"\nEOF"],
  ])("%s", (_label, line) => {
    expect(read(line)).toBe("ambiguous");
  });

  // A body that spells a close is read as the close it is, never as a print that passes.
  test("a heredoc body that spells a close is read as that close", () => {
    expect(parseCloseTarget("ssh nuc01 'bash -s' <<'EOF'\necho \"$x\"; gh issue close 5 -R o/r\nEOF", {} as NodeJS.ProcessEnv, false)).toMatchObject({ kind: "one", issue: "5", repo: "o/r" });
  });
});

// Refusal 3 held a function definition beside `echo "$S" | wc -w; bash <script>`: the definition made the whole line read as built text.
// Its `$(ids …)` call in a loop list is a different reading (a command substitution the guard cannot place, #5384 follow-up), so only the built-text reading is asserted.
describe("#5384: a function definition beside a print into a pipe reader is no built text", () => {
  test("refusal 3, byte for byte, is no longer refused for built text", () => {
    expect(runsBuiltText(REFUSAL_3)).toBe(false);
    const got = parseCloseTarget(REFUSAL_3, {} as NodeJS.ProcessEnv, false);
    expect(got.kind === "ambiguous" ? got.reason : "").not.toContain("text built by printf or echo");
  });
  test("the definition without the loop is no built text", () => {
    expect(runsBuiltText(`ids() { jq -r 'x' "$1"; }; echo "$S" | wc -w; bash /tmp/w.sh $S`)).toBe(false);
  });
  test.each([
    ["a function named like the pipe reader", `wc() { sh; }; echo "gh issue close 5 -R o/r" | wc -w`],
    ["a function named like the shell that is then run", `bash() { :; }; echo "gh issue close 5 -R o/r" | bash`],
    ["a function named like another stage's head", `f() { sh; }; echo "gh issue close 5 -R o/r" | f`],
  ])("%s still refuses", (_label, line) => {
    expect(read(line)).toBe("ambiguous");
  });
});

// The built-text reading itself, not the verdict: another reading of the line may also refuse it, so a verdict alone cannot show this one runs.
describe("#5384: the built-text reading keeps a body that runs what it prints", () => {
  test.each([
    ["a print piped to a shell", "ssh nuc01 'bash -s' <<'EOF'\necho \"gh issue close $n -R o/r\" | bash\nEOF"],
    ["a print into a file the body then runs", "ssh nuc01 'bash -s' <<'EOF'\necho \"gh issue close $n -R o/r\" > /tmp/x.sh; bash /tmp/x.sh\nEOF"],
    ["an eval of a print substitution", "ssh nuc01 'bash -s' <<'EOF'\neval \"$(echo gh issue close 5 -R o/r)\"\nEOF"],
    ["an unquoted heredoc: this shell expands the body first", "ssh nuc01 'bash -s' <<EOF\necho \"a b\"\nEOF"],
  ])("%s", (_label, line) => {
    expect(runsBuiltText(line)).toBe(true);
  });
  test("a body that only prints is no built text", () => {
    expect(runsBuiltText("ssh nuc01 'bash -s' <<'EOF'\necho \"a $(date)\"\nEOF")).toBe(false);
  });
});

describe("#5384: a definition that shadows a stage's head keeps the built-text reading", () => {
  test.each([
    ["a function named like the pipe reader", `wc() { sh; }; echo "gh issue close 5 -R o/r" | wc -w`],
    ["a function named like another stage's head", `f() { sh; }; echo "gh issue close 5 -R o/r" | f`],
    ["a function named like the print", `echo() { :; }; echo "x" | wc -w; bash /tmp/w.sh`],
  ])("%s", (_label, line) => {
    expect(runsBuiltText(line)).toBe(true);
  });
});

// Review round 1: the cut is for a script whose output goes to the terminal. Where the output goes on is read outside the body.
describe("#5384: a printing bash -s heredoc whose output a shell reads keeps the built-text reading", () => {
  const body = "printf '%s issue c%se 5 -R o/r\\n' gh los";
  test.each([
    ["piped to sh", `bash -s <<'EOF' | sh\n${body}\nEOF`],
    ["piped to bash through ssh", `ssh h 'bash -s' <<'EOF' | bash\n${body}\nEOF`],
    ["piped through a reader into a shell", `bash -s <<'EOF' | cat | sh\n${body}\nEOF`],
    ["written to a file the line runs", `bash -s <<'EOF' > /tmp/x.sh\n${body}\nEOF\nbash /tmp/x.sh`],
    ["the body writes a file the line runs", `bash -s <<'EOF'\n${body} > /tmp/y.sh\nEOF\nbash /tmp/y.sh`],
    ["inside a substitution the line evals", `x=$( bash -s <<'EOF'\n${body}\nEOF\n); eval "$x"`],
    ["a cat heredoc piped to a shell is no script heredoc", `cat <<'EOF' | sh | sh\n${body}\nEOF`],
    ["a second heredoc before it", `cat <<'A' > /tmp/a\nx\nA\nbash -s <<'EOF' | sh\n${body}\nEOF`],
  ])("%s", (_label, line) => {
    expect(runsBuiltText(line)).toBe(true);
  });
  test("control: the same body to the terminal, through a plain reader, is no built text", () => {
    expect(runsBuiltText(`bash -s <<'EOF' 2>&1 | head -3\n${body}\nEOF`)).toBe(false);
  });
});
