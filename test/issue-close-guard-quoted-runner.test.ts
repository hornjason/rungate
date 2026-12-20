/**
 * #4964: IssueCloseGuard reads a shell name inside quoted prose as text.
 *
 * `runsBuiltText` tested its shell-name pattern on the line with every quote
 * removed, so a word of an echo's text ("Re-arm with bash <path>"), an awk
 * string or a perl replacement counted as a shell. A shell reads a quoted
 * word as a command only where a command can begin: the first word of the
 * text, or right after `;`, `&`, `|`, `(`, a backtick, a newline, a shell
 * keyword or a wrapper. The operand of `-c`, ssh's remote command and a
 * double-quoted string holding `$(` or a backtick are still read whole.
 *
 * Serves no criterion: lane goal 2's IssueCloseGuard over-refusal count.
 */
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { COMMENT_INVOCATION } from "../hooks/lib/comment-template";
import { parseCloseTarget } from "../hooks/lib/utils";

setDefaultTimeout(30_000);

// The way hooks/IssueCloseGuard.hook.ts calls it, with the hook's own comment pattern.
const read = (line: string) => parseCloseTarget(line, {} as NodeJS.ProcessEnv, COMMENT_INVOCATION.test(line)).kind;

describe("#4964: a shell name that is a word of quoted prose reads none", () => {
  test.each([
    ["1 live: a Decisions handoff line", `echo '12:00 coord-decisions-3 d: past 250k at a stop point. Re-arm with bash ~/.rungate/tmp/dec91/rearm.sh (seen file dedupes)' >> ~/.rungate/coord/lanes/decisions.last-handoff.txt; tail -1 ~/.rungate/coord/lanes/decisions.last-handoff.txt | cut -c1-80`],
    ["2 live: perl replacement holding source", `perl -0pi -e 's|names another pull request.s Follow-ups is no source \\(#3116.s misread, #2961\\)\\.|x|' plugins/f/helm-file.ts; perl -ni -e 'print unless /x/' plugins/f/helm-file.ts`],
    ["3a echo with source in prose", `echo "the source is here" | cut -c1-5`],
    ["3a2 echo text opening with eval, piped", `echo "eval results are in" | wc -l`],
    ["3a3 echo text opening with source, piped", `echo "source is here" | tee log`],
    ["3a4 echo text with a separator before bash", `echo "Done; bash x.sh" | tee -a log`],
    ["3a5 echo text with a paren before bash", `echo "Re-arm (bash x)" | tee -a log`],
    ["3b awk string with source", `awk 'NR==6 {print; print "the row at its source"; next} {print}' a.md > b.md`],
    ["3c prose with bash", `echo 'Re-arm with bash ~/x/rearm.sh.' >> ~/n.txt; tail -1 ~/n.txt | cut -c1-80`],
    ["3d prose with bash -c", `echo "it lacks a bash -c refusal" >> ~/n.txt && tail -1 ~/n.txt | cut -c1-80`],
    ["3e perl replacement with source", `perl -0pi -e 's|is no source|is no origin|' f.ts; perl -ni -e 'print unless /x/' g.sh`],
  ])("%s", (_name, line) => {
    expect(read(line)).toBe("none");
  });
});

describe("#4964: a shell that a shell would run still reads ambiguous", () => {
  test.each([
    `printf 'gh issue close 5 -R o/r\\n' | sh`,
    `echo "gh issue close 5 -R o/r" | bash`,
    `echo 'gh issue close 5 -R o/r' > x.sh; bash x.sh`,
    // the close is split, so only the shell name can make the line ambiguous
    `printf 'gh iss%s close 5' ue | sh`,
    `printf 'gh iss%s close 5' ue > f; tmux new 'FOO=1 bash f'`,
    `printf 'gh iss%s close 5' ue > f; tmux new 'env FOO=1 bash f'`,
    `printf 'gh iss%s close 5' ue > f; tmux new 'sudo -u x bash f'`,
    `printf 'gh iss%s close 5' ue > f; tmux new 'timeout 5 bash f'`,
    `printf 'gh iss%s close 5' ue > f; tmux new 'nice -n 5 bash f'`,
    `printf 'gh iss%s close 5' ue > f; tmux new 'xargs -I {} bash f'`,
    `printf 'gh iss%s close 5' ue > f; tmux new '2>&1 bash f'`,
    `printf 'gh iss%s close 5' ue > f; tmux new 'cd x; >/dev/null bash f'`,
    // a backslash pair before a closing quote does not open a quote that was closed
    `printf 'gh iss%s close 5' ue | tr -d "\\\\" | sudo -u root bash`,
    `printf "gh iss%s close 5 \\\\" ue | sudo -u root bash`,
    `printf 'gh iss%s close 5' ue > /tmp/x; tmux new 'sh /tmp/x'`,
    `echo 'run it with bash' | sh`,
    `echo x | xargs -I{} sh -c 'echo {} | bash'`,
    `ssh h 'printf "gh iss%s close 5" ue | sh'`,
    `echo 'printf x' | nohup bash`,
    `printf 'gh iss%s close 5' ue | sudo bash`,
    `echo "then bash" | sh -c 'cat | sh'`,
    `X="$(printf 'gh iss%s close 5' ue | sh)"`,
    `echo 'cd /x\nbash y' > r.sh; ./r.sh`,
    // a quoted word that is only a shell name, a name after a flag word, a -c operand, ssh's command, a double-quoted substitution
    `printf 'gh iss%s close 5' ue | "sh"`,
    `echo x | awk '{print " -c source "}'`,
    `su -c "echo hi bash" root`,
    `ssh h 'echo a b sh'`,
    `echo "x $(printf y) bash" > f`,
    `echo 'x'; eval "echo y; bash"`,
  ])("%s", line => {
    expect(read(line)).toBe("ambiguous");
  });
});
