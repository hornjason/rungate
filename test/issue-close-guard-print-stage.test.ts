/**
 * #4945: a print word beside a shell word is not, by itself, built text that is run.
 *
 * `runsBuiltText` used to return true when a print word and a runner word both
 * appeared anywhere in the line, whether or not the print's output reached the
 * runner. Four lines that close nothing were refused that way on 2026-12-19.
 * The fix narrows where a print's output goes: a print whose output goes only
 * to a file or to the line's stdout, and a runner that is a script receiving
 * the words as an argument, are not run text. A print fed to a runner through a
 * variable, a file read or a pipe stays ambiguous.
 *
 * Serves no criterion: lane goal 2's IssueCloseGuard over-refusal count.
 */
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { parseCloseTarget, runsBuiltText } from "../hooks/lib/utils";

setDefaultTimeout(30_000);

const read = (line: string) => parseCloseTarget(line, {} as NodeJS.ProcessEnv, true).kind;

const CARRY = [
  `NOW=$(date -u +%FT%H:%MZ); T=/tmp/c.md.tmp.$$; cat > "$T" <<EOF`,
  `# carry, written $NOW`,
  `- Order: work-this-next first, then Ready`,
  `EOF`,
  `mv "$T" /tmp/c.md && echo "carry written $NOW"`,
].join("\n");

describe("#4945: lines that close nothing read none", () => {
  test.each([
    [
      "1: a brace group whose output goes only to a file",
      `{ printf "~/relay.sh coord:nuc01-rungate <<'DELIM'\\n" "$DL"; cat msg; printf '%s\\n' "$DL"; } > relay-b92-1.sh`,
    ],
    ["2: a script argument that names the words", `bash find-refusal.sh 40 "text built by printf or echo is run by this line"`],
    [
      "3: an xargs sh -c whose echo goes to stdout",
      `grep -rl 'audit-closing-references' ~/Projects/fleetglass/.github/workflows/ | head -2 | xargs -I{} sh -c 'echo {}; grep -n -A6 "^on:" {}'`,
    ],
    ["4: a heredoc written to a file, moved, then echoed", CARRY],
  ])("%s", (_label, line) => {
    expect(read(line)).toBe("none");
  });
});

describe("#4945: a print fed to a runner stays ambiguous", () => {
  test.each([
    ["a pipe into sh", `printf 'gh issue close 5 -R o/r\\n' | sh`],
    ["a variable into bash", `echo "$c" | bash`],
    ["an eval of a substitution", `eval "$(echo gh issue close 5)"`],
    ["a brace group written to a file, then run", `{ printf 'gh issue close 5 -R o/r\\n'; } > /tmp/x.sh; bash /tmp/x.sh`],
    ["an xargs sh -c that runs the echo", `echo 5 | xargs -I{} sh -c 'echo {}; gh issue close {} -R o/r'`],
  ])("%s", (_label, line) => {
    expect(read(line)).toBe("ambiguous");
  });

  test.each([
    ["a file the line wrote, named quoted to a script", `echo gh issue > a; echo close 1 > b; bash run.sh "a" "b"`],
    ["a print piped into an xargs sh -c", `printf 'gh issue close 5\\n' | xargs -I{} sh -c 'echo {}'`],
    ["an sh -c script that pipes its own print into a shell", `ls | xargs -I{} sh -c 'printf "ls" | sh'`],
    ["a print inside sh -c piped on to a shell", `sh -c 'echo gh issue close 5' | sh`],
    ["an sh -c script that writes a file the line runs", `sh -c 'printf "gh issue close 5" > x.sh'; bash x.sh`],
    ["a cat heredoc body with a print and a runner, then bash on the file", `cat > f <<EOF\nprintf 'x' | bash\nEOF\nbash f`],
    ["a cat heredoc body opening with an expansion, beside an echo", `A=gh; cat > f <<EOF\n$A issue close 5\nEOF\necho hi; bash f`],
    ["a cat heredoc piped into a shell", `cat <<EOF | sh\n# note\nEOF\necho hi`],
    ["an unquoted heredoc operator in a print's line", `printf x > f <<EOF\n# c\nEOF\nbash f`],
  ])("%s", (_label, line) => {
    expect(read(line)).toBe("ambiguous");
  });

  // Rows with no close word, read through runsBuiltText itself: the refusal is the print-to-runner reading, not a close word in a layer.
  test.each([
    ["a script argument that decodes into a shell", `bash ssh-run.sh host 'echo Z2ggaXNzdWUgY2xvc2UgNQ== | base64 -d | sh'`],
    ["a script argument that prints into a shell", `bash ssh-run.sh host 'printf ls | base64 -d | bash'`],
    ["a script argument that prints into a shell, then an echo", `bash ssh-run.sh host 'printf ls | bash' && echo ok`],
    ["a script argument that decodes into a shell, then an echo", `bash ssh-run.sh host 'echo bHM= | base64 -d | sh' && echo ok`],
    ["an env sh -c whose print is piped to a shell", `env sh -c 'echo ls' | sh`],
    ["an env sh -c whose print is written to a file the line runs", `env sh -c 'echo ls' > x.sh; bash x.sh`],
    ["an xargs sh -c whose print is piped to tee, then the file run", `ls | xargs -I{} sh -c 'printf "%s issue close %s\\n" gh 5 | tee o.sh'; bash o.sh`],
    ["an env sh -c whose print is piped to tee, then the file run", `env sh -c 'printf "%s issue close %s\\n" gh 5 | tee o.sh'; bash o.sh`],
    ["a non-cat stage opening a heredoc into a shell", `echo ls; sh <<EOF\n# c\nEOF`],
    ["a heredoc body that prints to a file, then the file run", `cat > f <<EOF\necho ls > o.sh\nEOF\nbash f; bash o.sh`],
    ["a heredoc body that runs a file a print wrote", `echo ls > o.sh; cat > f <<EOF\nbash o.sh\nEOF\n./f`],
    ["a second heredoc on the line", `printf ls | cat <<A; cat > f <<EOF\n# c\nEOF\nA`],
    ["a cat heredoc body opening with an expansion, no close word",`A=ls; cat > f <<EOF\n$A -la\nEOF\necho hi; bash f`],
  ])("runsBuiltText: %s", (_label, line) => {
    expect(runsBuiltText(line)).toBe(true);
  });

  test("a hundred heredoc openers with no closer read in linear time", () => {
    const line = Array.from({ length: 8000 }, () => "cat <<-EOF").join("\n");
    const t = performance.now();
    runsBuiltText(line);
    expect(performance.now() - t).toBeLessThan(1000);
  });

  test.each([
    ["a pipe into sh with no close word", `printf 'ls -la\\n' | sh`],
    ["a variable into bash with no close word", `echo "$cmd" | bash`],
    ["a file read into sh with no close word", `{ printf 'ls\\n'; } > /tmp/y.sh; sh < /tmp/y.sh`],
    ["a brace group piped into sh", `{ printf 'a\\n'; echo b; } | sh`],
  ])("%s", (_label, line) => {
    expect(read(line)).toBe("ambiguous");
  });
});
