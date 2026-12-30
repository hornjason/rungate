/**
 * #5384: IssueCloseGuard refused two lines that close nothing and run no built text:
 *  1. an echo/printf whose quoted data holds a `$( )`, only appended to a file, beside a `bash` run of a different literal script;
 *  2. an echo/printf of an expansion inside a quoted heredoc handed to `ssh … 'bash -s'` (a literal script).
 * Text a shell really runs (a pipe, an eval, `bash -c "$( … )"`, the file the print wrote) is still refused.
 *
 * Serves no criterion: worker friction (IssueCloseGuard over-refusal).
 */
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { parseCloseTarget } from "../hooks/lib/utils";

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
    ["refusal 3, byte for byte", REFUSAL_3],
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
    ["the shell runs the file the print wrote", `echo "$(date) gh issue close 5 -R o/r" > /tmp/x.sh; bash /tmp/x.sh`],
    ["the shell runs the file the print appended to, with data of a substitution", `echo "$(date) x" >> /tmp/x.sh; bash /tmp/x.sh`],
    ["a print piped to a shell inside a quoted ssh heredoc", "ssh nuc01 'bash -s' <<'EOF'\necho \"gh issue close $n -R o/r\" | bash\nEOF"],
    ["a print into a file the heredoc body then runs", "ssh nuc01 'bash -s' <<'EOF'\necho \"gh issue close $n -R o/r\" > /tmp/x.sh; bash /tmp/x.sh\nEOF"],
    ["an eval of a print inside a quoted ssh heredoc", "ssh nuc01 'bash -s' <<'EOF'\neval \"$(echo gh issue close 5 -R o/r)\"\nEOF"],
    ["a heredoc body that spells a close", "ssh nuc01 'bash -s' <<'EOF'\necho \"$x\"; gh issue close 5 -R o/r\nEOF"],
  ])("%s", (_label, line) => {
    expect(read(line)).toBe("ambiguous");
  });
});
