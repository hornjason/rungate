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

describe("#4968 (A): a separator in a print's text on a file-writing line is text when no later command can run the file", () => {
  test.each([
    ["A1 issue's spelling", `echo "Done; bash x.sh" > log`],
    ["A2 append, then a reader of another file", `echo "Done; bash x.sh" >> ~/n.log && tail -1 ~/n.log`],
    ["A3 printf, stderr redirect beside", `printf 'ok (bash y)\\n' > out.txt 2>&1`],
    ["A4 a later command that names another file", `echo "Done; sh x.sh" > log; cat other.txt | wc -l`],
    ["A5 redirect to /dev/null", `echo "Done; bash x.sh" > /dev/null`],
  ])("%s", (_name, line) => {
    expect(read(line)).toBe("none");
  });
});

describe("#4968 (B): a gh comment argument is text, a shell -c operand is code", () => {
  test.each([
    ["B1 issue close --comment, first word bash", `echo "closing" >&2 && gh issue close 4964 --comment "bash fix landed"`],
    ["B2 issue close -c, bash later in the text", `gh issue close 4964 -c "The echo path runs under bash"`],
    ["B3 issue comment --body", `gh issue comment 4964 --body "bash fix landed"`],
    ["B4 pr create --title", `gh pr create --title "bash guard reads text" --body-file b.md`],
    ["B5 a separator inside the comment text", `echo "closing" >&2 && gh issue close 4964 --comment "done; bash x"`],
    ["B6 a repo flag before the subcommand", `gh -R o/r issue close 4964 -c "bash fix landed"`],
    ["B7 --repo before the subcommand", `echo "closing" >&2 && gh --repo o/r issue close 4964 --comment "The echo path runs under bash"`],
    ["B8 an env assignment before gh", `GH_HOST=github.com gh issue close 4964 -c "The echo path runs under bash"`],
    ["B9 sudo before gh", `sudo gh issue close 4964 -c "bash fix landed"`],
  ])("%s", (_name, line) => {
    // The close is named by flag value, so the line is read as a close of #4964 in no repo: it is never `none` for a close,
    // but the shell name must not be what makes it ambiguous. Compare against the same line with the shell name replaced.
    const control = line.replace(/bash/g, "zzzz");
    expect(read(line)).toBe(read(control));
  });

  test.each([
    `gh issue close 4964 -R o/r --comment "x" && bash -c 'gh issue close 5 -R o/r'`,
    `echo "x" | gh issue close 4964 -R o/r -c "$(bash -c 'echo hi')"`,
    `gh issue close 4964 -R o/r --comment "x"; echo 'cd x\nbash y' > r.sh; ./r.sh`,
    `printf 'gh iss%s close 5' ue | gh api -X POST --field q="bash x" | sh`,
  ])("a shell still reads ambiguous: %s", line => {
    expect(read(line)).toBe("ambiguous");
  });
});

describe("#4964: a shell that a shell would run still reads ambiguous", () => {
  test.each([
    // #4968 (A): a later command that can run the written file keeps the refusal
    `echo "gh issue close 5 -R o/r; bash x.sh" > r.sh; ./r.sh`,
    `echo "gh issue close 5 -R o/r; bash y" >&1.sh; ./1.sh`,
    `echo "gh issue close 5 -R o/r; bash y" >&1.sh && chmod +x 1.sh && ./1.sh`,
    `echo "gh issue close 5 -R o/r; bash x.sh" > r.sh && chmod +x r.sh && ./r.sh`,
    `echo "Done; bash x.sh" > "$f"; ./x`,
    // the review of #4968: each spelling below runs the written file on the same line, and none holds a shell name outside the text
    `echo 'x; G=iss; bash -c "gh \${G}ue close 5 -R o/r"' >&r.sh; ./r.sh`,
    `echo 'x; G=iss; bash -c "gh \${G}ue close 5 -R o/r"' > r.sh; ./r.{sh,}`,
    `echo 'x; G=iss; bash -c "gh \${G}ue close 5 -R o/r"' > r.sh; ./r.s{h,}`,
    `echo 'x; G=iss; bash -c "gh \${G}ue close 5 -R o/r"' > r.sh; ./r.s\\\nh`,
    `echo 'x; G=iss; bash -c "gh \${G}ue close 5 -R o/r"' > r.sh; sort --compress-program=./r.sh x`,
    `echo "x; bash ~/close.sh" > log; tail -1 log | xargs -I{} sh -c {}`,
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
    `echo 'gh issue close 5 -R o/r with bash' | sh`,
    `echo x | xargs -I{} sh -c 'echo {} | bash'`,
    `ssh h 'printf "gh iss%s close 5" ue | sh'`,
    `echo 'printf x' | nohup bash`,
    `printf 'gh iss%s close 5' ue | sudo bash`,
    `echo "gh issue close 5 -R o/r then bash" | sh -c 'cat | sh'`,
    `X="$(printf 'gh iss%s close 5' ue | sh)"`,
    `echo 'cd /x\ngh issue close 5 -R o/r\nbash y' > r.sh; ./r.sh`,
    // a quoted word that is only a shell name, a name after a flag word, a -c operand, ssh's command, a double-quoted substitution
    `printf 'gh iss%s close 5' ue | "sh"`,
    `echo x | awk '{print " -c source "}'`,
    `su -c "echo gh issue close 5 -R o/r bash" root`,
    `ssh h 'echo gh issue close 5 -R o/r b sh'`,
    // #5370: `echo "x $(printf y) bash" > f` is data written to a file and reads as none; the substitution is code, so it keeps the refusal when it runs a shell.
    `echo "x $(printf y | bash)" > f`,
    `echo 'x'; eval "echo y; bash"`,
  ])("%s", line => {
    expect(read(line)).toBe("ambiguous");
  });
});
