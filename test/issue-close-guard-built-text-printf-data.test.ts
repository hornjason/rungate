/**
 * #5370: IssueCloseGuard refused a printf whose quoted data holds a command substitution and a shell word
 * (`bash -s`), though the text is only appended to a file and nothing runs it. The words inside the data,
 * or a separate `bash -n <file>` on the same line, made the built text read as run. Text a shell really runs
 * (`printf … | bash`, `eval "$(printf …)"`, `bash -c "$(echo …)"`) is still refused.
 *
 * Serves no criterion: worker friction (IssueCloseGuard over-refusal).
 */
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { parseCloseTarget } from "../hooks/lib/utils";

setDefaultTimeout(30_000);

const read = (line: string) => parseCloseTarget(line, {} as NodeJS.ProcessEnv, false).kind;

// Refusal 1, an Ops session: two ledger lines appended to a notes file. Byte for byte from the issue.
const REFUSAL_1 = "cd ~ && printf '%s\\n' \"- $(date -u +%H:%MZ) 2026-12-29 Ops-366, FindingArbiter OVER_CAP (UNMEASURED config) on rungate draft 2 (count 1, measured: one refused filing + re-prep ~1 min): rungate main moved to 9c78b0ca between helm-file prep's fetch and the gh issue create, so the hook read the strict cap 1; a git fetch and re-prep filed #5368. code: steward/helm-file.ts prep (fetch-then-print window); consumer: no; ships: plugin.\" \"- $(date -u +%H:%MZ) 2026-12-29 Ops-366, IssueCloseGuard refusal of my own ssh read (count 1, rewritten, not a guard-fix candidate: text built by echo was piped into ssh bash -s, which the guard cannot vet): a loop piping (echo vars; cat script) into ssh bash -s. Rewritten as two script files sent with ssh bash -s < file. builder-fleet-481 drew the same refusal text at the same minute (its command unknown).\" >> ~/.rungate/coord/tmp/ops363-notes.md; date -u +%H:%MZ";

// Refusal 2, a builder lane: a python heredoc edits a file, then `bash -n` checks it and perl reads compare it. Byte for byte from the issue.
// Its comment line holds an apostrophe (`row's`): the unterminated quote is what the guard read as run text.
const REFUSAL_2 = "cd /tmp/fb479-2687 && python3 - <<'EOF'\np='plugins/fleetglass/src/coordinator/battery-rows/2687-p150-batch.sh'\ns=open(p).read()\nadd = \"\"\"'../../agents/Coordinator.md|s/`dispatch\\\\.ts park --repo-dir <folder> --issue <N> --name w<k> --wait /`dispatch.ts park --wait /|2687 T12 (AI Review on PR #2698): the P-150 park form drops --repo-dir, --issue and --name, so park refuses it'\n'../../agents/Coordinator.md|s/\\\\*\\\\*Without a PR or its own `Blocked:` wait\\\\*\\\\* \\\\(\"release its claim\"\\\\)/**Without a PR** (\"release its claim\")/|2687 T12b (AI Review on PR #2698): the release clause reads as every no-PR stop, beside the park-only stop on its own wait'\n)\"\"\"\nassert s.rstrip().endswith(\")\")\ns = s.rstrip()[:-1] + add + \"\\n\"\nopen(p,'w').write(s)\nEOF\nbash -n plugins/fleetglass/src/coordinator/battery-rows/2687-p150-batch.sh && echo syntax-ok; tail -3 plugins/fleetglass/src/coordinator/battery-rows/2687-p150-batch.sh | cut -c1-200\n# apply each new row's perl by hand to confirm it changes the file\nfor i in 1 2; do :; done\nperl -0pe 's/`dispatch\\.ts park --repo-dir <folder> --issue <N> --name w<k> --wait /`dispatch.ts park --wait /' plugins/fleetglass/agents/Coordinator.md | cmp -s - plugins/fleetglass/agents/Coordinator.md && echo \"row1 NO-OP\" || echo \"row1 changes\"\nperl -0pe 's/\\*\\*Without a PR or its own `Blocked:` wait\\*\\* \\(\"release its claim\"\\)/**Without a PR** (\"release its claim\")/' plugins/fleetglass/agents/Coordinator.md | cmp -s - plugins/fleetglass/agents/Coordinator.md && echo \"row2 NO-OP\" || echo \"row2 changes\"";

describe("#5370: a printf or echo whose data only goes to a file closes nothing", () => {
  test.each([
    ["the minimal line: a substitution and `bash -s` in the data, appended to a file", `printf '%s\\n' "- $(date -u +%H:%MZ) a bash -s pipe" >> /tmp/f.txt`],
    ["control: the same line without a shell word", `printf '%s\\n' "- $(date -u +%H:%MZ) plain words" >> /tmp/f.txt`],
    ["control: an echo whose data names bash -s", `echo "$HOME: a bash -s pipe" >> /tmp/f.txt`],
    ["refusal 1, byte for byte", REFUSAL_1],
    ["refusal 2, byte for byte", REFUSAL_2],
    ["an eval word in the data, written to a file", `printf '%s\\n' "- $(date -u +%H:%MZ) eval of text" >> /tmp/f.txt`],
    ["control: a comment line after a print into a file (read the same on main)", "echo ok > f\n# hello"],
    ["a comment line with an apostrophe after a print into a file", "echo ok > f\n# the row's perl"],
    ["two print arguments with a substitution each, a shell word in both", `printf '%s\\n' "$(date) a bash -s" "$(date) b eval x" >> /tmp/n.md`],
    ["a printf of data with bash -s to stdout, then a separate bash -n", `printf '%s\\n' "$(date) a bash -s pipe" > /tmp/f.sh; bash -n /tmp/f.sh`],
  ])("%s", (_label, line) => {
    expect(read(line)).toBe("none");
  });
});

describe("#5370: text a shell really runs is still refused", () => {
  test.each([
    ["printf piped to bash, with an expansion", `printf '%s\\n' "$(date)" | bash`],
    ["eval of a printf substitution", `eval "$(printf '%s' x)"`],
    ["bash -c of an echo substitution", `bash -c "$(echo x)"`],
    ["printf with a substitution piped to bash -s", `printf '%s\\n' "$(date) a bash -s pipe" | bash -s`],
    ["printf data with a substitution, piped to ssh bash -s", `printf '%s\\n' "$(date)" | ssh host bash -s`],
    ["a comment line does not hide a runner after it", "echo ok > f\n# the row's perl\nbash f"],
    ["a substitution that runs a shell, in a print argument", `printf '%s\\n' "a $(bash x.sh) b" >> /tmp/n.md`],
    ["a data word, a script file written and then run by bash", `printf '%s\\n' "\$(date) a bash -s" > r.sh; bash r.sh`],
    // The data of a print is only data around the substitutions it holds: a substitution that runs a shell is code (review round 1).
    ["a nested double quote inside the substitution, piped to bash", String.raw`echo "$(printf "gh issue clo%s 5" se | bash)" >> n.md`],
    ["a nested double quote and a separator inside the substitution", String.raw`echo "$(echo "x"; printf 'gh issue clo%s 5' se | bash)" > /tmp/n.log`],
    ["a case pattern's paren inside the substitution", String.raw`printf '%s' "$(case a in a) printf 'gh issue clo%s 5' se | bash;; esac)" >> n.md`],
    ["a comment's paren inside the substitution", "echo \"a $(true # )\nprintf 'gh issue c%se 5' los | sh)\" >> n.md"],
    ["a ${x//)/} inside the substitution", "echo \"a $(echo ${x//)/} ; printf 'gh issue c%se 5' los | sh)\" >> n.md"],
    ["a backtick substitution that runs a shell", "echo \"x `printf 'gh issue clo%s 5' se | bash`\" >> n.md"],
    ["a comment line inside a heredoc body is data, and a runner follows", "cat <<'EOF' > n.txt\n# it's\nEOF\nprintf 'gh issue clo%s 5' se | bash"],
    ["a quote opened in a heredoc body does not hide a comment line that is really in a string", "cat <<'EOF' > /tmp/n.txt\na \"b\nEOF\necho \"x\n# $(printf 'gh issue clo%s 5' se | bash)\""],
    ["data with an empty substitution, written to a script that is then run by path (review round 2)", String.raw`echo "$(true) bash x" > r.sh; ./r.sh`],
    ["an astral character before a print with a substitution, a redirect right after it (review round 2)", String.raw`echo "😀"; echo "$(true) bash x" > r.sh; ./r.sh`],
    ["a printf written to a file, then that file run, spelling a close","printf 'gh issue close 5' > r.sh; bash r.sh"],
  ])("%s", (_label, line) => {
    expect(read(line)).toBe("ambiguous");
  });
});
