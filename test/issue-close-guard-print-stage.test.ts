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
    ["a cat heredoc body with a print and a runner, then bash on the file", `cat > f <<EOF\nprintf 'gh issue close 5' | bash\nEOF\nbash f`],
    ["a cat heredoc body opening with an expansion, beside an echo", `A=gh; cat > f <<EOF\n$A issue close 5\nEOF\necho hi; bash f`],
    ["a cat heredoc piped into a shell", `cat <<EOF | sh\n# gh issue close 5 -R o/r\nEOF\necho hi`],
    ["an unquoted heredoc operator in a print's line", `printf 'gh issue close 5' > f <<EOF\n# c\nEOF\nbash f`],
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

  test("a pipe into sh with no close word reads none (inert text, #5162)", () => {
    expect(read(`printf 'ls -la\\n' | sh`)).toBe("none");
  });

  test.each([
    ["a variable into bash with no close word", `echo "$cmd" | bash`],
    ["a file read into sh with no close word", `{ printf 'ls\\n'; } > /tmp/y.sh; sh < /tmp/y.sh`],
    ["a brace group piped into sh", `{ printf 'a\\n'; echo b; } | sh`],
  ])("%s", (_label, line) => {
    expect(read(line)).toBe("ambiguous");
  });
});

/**
 * #4987: two more shapes that close nothing and read ambiguous.
 * (A) a print written to a file that a later script only receives as an argument: with an absolute name, that read none
 *     already (#4871); a relative name stays a use the line may run, because a `cd` can move it, so it read ambiguous.
 * (B) an echo inside a `bash -c` or ssh script typed in the line: the script is a literal, and what it prints goes to stdout.
 */
describe("#4987: a print into a data file, or inside a literal script, runs nothing", () => {
  const TICK = `printf '%s\\t%s\\n' https://github.com/o/r/issues/5 '(prep, create, after: …)'`;
  const LIMA = `ssh -o BatchMode=yes mini 'limactl shell gha -- bash -c "for n in 1 4 5; do echo \\"\\$n \\$(systemctl is-enabled u-\\$n)\\"; done; df -h /"'`;
  test.each([
    ["A1: the issue's line, an absolute file", `${TICK} > /tmp/x/ticks.tsv; bash ~/.rungate/coord/tmp/fttick.sh /tmp/x/ticks.tsv tick`],
    ["A2: a relative file handed to a script by its path", `${TICK} > ticks.tsv; bash ~/.rungate/coord/tmp/fttick.sh ticks.tsv tick`],
    ["A3: a relative file, on two lines", `${TICK} > ticks.tsv\nbash fttick.sh ticks.tsv tick`],
    ["B1: an echo in an ssh script that holds a bash -c", LIMA],
    ["B2: a single-quoted bash -c script", `bash -c 'echo hi; ls'`],
    ["B3: a double-quoted sh -c script with no expansion", `sh -c "echo hi; ls"`],
    ["B4: an ssh remote string that is a literal", `ssh mini 'echo hi; df -h /'`],
    ["B5: a bash -c inside an ssh string", `ssh mini 'bash -c "echo hi; ls"'`],
    ["B6: a bash -c run by another command", `limactl shell gha -- bash -c 'echo hi; uptime'`],
  ])("%s", (_label, line) => {
    expect(read(line)).toBe("none");
  });

  test.each([
    ["A: two prints that spell a close between them, an absolute file each, handed to a script", `echo gh issue > /tmp/a; echo close 1 > /tmp/b; bash run.sh /tmp/a /tmp/b`],
    ["A: a relative file the line then runs",`printf 'gh issue close 5 -R o/r\\n' > r; bash r`],
    ["A: a relative file the script run is passed, then run", `${TICK} > ticks.tsv; bash fttick.sh ticks.tsv tick; bash ticks.tsv`],
    ["A: a relative file, then a cd and a run", `printf 'gh issue close 5 -R o/r\\n' > r; cd d; bash r`],
    ["A: a relative file a shell reads on stdin", `printf 'gh issue close 5 -R o/r\\n' > r; bash < r`],
    ["B: a literal that runs an absolute file the line printed", `printf '\\x67\\x68' > /tmp/f; bash t.sh /tmp/f; bash -c 'sh /tmp/f'`],
    ["B: a literal that sources a relative file the line printed", `printf '\\x67\\x68' > f; bash t.sh f; bash -c '. f'`],
    ["B: an ssh literal that runs a file the line printed", `printf '\\x67\\x68' > /tmp/f; ssh localhost 'sh /tmp/f'`],
    ["B: a literal that evals a printed file", `printf '\\x67\\x68' > f; bash t.sh f; bash -c 'eval "$(cat f)"'`],
    ["B: a literal that runs a file a print piped to tee", `printf '\\x67\\x68' | tee f; bash -c 'sh f'`],
    ["B: a bash -c script built by a substitution", `bash -c "$(printf 'ls')"`],
    ["B: a bash -c double-quoted script that expands a variable", `bash -c "echo hi; $c"`],
    ["B: a script piped on into a shell", `bash -c 'echo gh issue close 5 -R o/r' | sh`],
    ["B: an ssh script that pipes its echo into a shell", `ssh mini 'echo gh issue close 5 -R o/r | sh'`],
    ["B: an ssh script that pipes its echo into a bash -c", `ssh mini 'bash -c "echo gh issue close 5 -R o/r | bash"'`],
    ["B: a script that writes a file the line runs", `bash -c 'echo gh issue close 5 -R o/r > o.sh'; bash o.sh`],
    ["B: a script that pipes its print to tee, then the file run", `bash -c 'echo gh issue close 5 -R o/r | tee o.sh'; bash o.sh`],
    ["B: a script fed by a pipe", `echo ls | bash -c 'read l; $l'`],
    ["B: a script that eval-s a substitution of its own echo", `bash -c 'eval "$(echo ls)"'`],
  ])("%s stays ambiguous", (_label, line) => {
    expect(read(line)).toBe("ambiguous");
  });
});

/**
 * #5017: prose in a data print is not a print that could spell a close.
 * `printCouldSpellClose` asked whether the print's literal letters hold, as a bag, the letters of `gh issue close`: any prose
 * of about twenty words does, so a printed note beside a script run that was handed its file read ambiguous. The reading is now
 * whether the pieces the print is built from (a format's literal runs, each argument) can be put in some order that holds
 * `ghissueclose` in sequence, which is what a splice (`printf 'gh issue c%se 5' los`, `printf '%s %s' gh issue`) needs.
 */
describe("#5017: a printed note that only holds the letters of a close runs nothing", () => {
  const tsv = (a: string, b: string) => `printf '%s\\t%s\\n' '${a}' '${b}' > /tmp/t.tsv; bash /tmp/s.sh /tmp/t.tsv tick`;
  test.each([
    ["the issue's refused line", tsv("Not filed yet: the card", "filed as rungate")],
    ["neighbour: a shorter first note", tsv("Not filed yet:", "as rungate")],
    ["neighbour: a note with no close letters in order", tsv("Not a b c d e f g", "h i j rungate k l m n")],
    ["neighbour: the write alone", `printf '%s\\t%s\\n' 'Not filed yet: the card' 'filed as rungate' > /tmp/t.tsv`],
  ])("%s", (_label, line) => {
    expect(read(line)).toBe("none");
    expect(runsBuiltText(line)).toBe(false);
  });

  test.each([
    ["a printf spliced into a close, an absolute file handed to a script", `printf 'gh issue c%se 5' los > /tmp/f; bash run.sh /tmp/f`],
    ["a printf of three words that spell a close", `printf '%s %s %s' gh issue close > /tmp/f; bash run.sh /tmp/f`],
    ["an echo of a close, an absolute file handed to a script", `echo gh issue close 5 > /tmp/f; bash run.sh /tmp/f`],
    ["two prints that spell a close between them, the files handed in reverse", `echo gh issue > /tmp/a; echo close 1 > /tmp/b; bash run.sh /tmp/b /tmp/a`],
    ["a note around a close", tsv("Not filed yet: gh issue", "close it, as rungate")],
  ])("%s stays ambiguous", (_label, line) => {
    expect(read(line)).toBe("ambiguous");
  });

  test.each([
    ["a printf piped into bash, with the refused words", `printf '%s\\t%s\\n' 'Not filed yet: the card' 'filed as rungate' | bash`],
    ["a printf in bash -c \"$(…)\"", `bash -c "$(printf '%s\\t%s\\n' 'Not filed yet: the card' 'filed as rungate')"`],
  ])("%s stays ambiguous", (_label, line) => {
    expect(runsBuiltText(line)).toBe(true);
  });
});

describe("#5017: the ordered reading holds past a few pieces", () => {
  const NOTE = `'Not filed yet: the card' 'filed as rungate'`;
  test.each([
    ["four columns, so escapes and arguments make eight pieces", `printf '%s\\t%s\\t%s\\t%s\\n' ${NOTE} x y > /tmp/t.tsv; bash /tmp/s.sh /tmp/t.tsv tick`],
    ["two tsv writes, then the script", `printf '%s\\t%s\\n' ${NOTE} > /tmp/a.tsv; printf '%s\\t%s\\n' ${NOTE} > /tmp/b.tsv; bash /tmp/s.sh /tmp/a.tsv /tmp/b.tsv`],
    ["one note whose words hold the letters in order", `printf "%s\\n" "good hands, if I see sure unclosed lots of eggs" > /tmp/t.tsv; bash /tmp/s.sh /tmp/t.tsv tick`],
    ["an echo -e note", `echo -e 'Not filed yet:\\tthe card\\nfiled as rungate' > /tmp/t.tsv; bash /tmp/s.sh /tmp/t.tsv tick`],
  ])("%s reads none", (_label, line) => {
    expect(read(line)).toBe("none");
  });

  test.each([
    ["arguments in the reverse of the order that spells it, a %5s directive", `printf '%5s %s' 'issue close' gh > /tmp/f; bash run.sh /tmp/f`],
    ["a literal backslash-e, which the shell reads as e", `printf "%s %s" "gh issu\\e" "close" > /tmp/t.tsv; bash /tmp/s.sh /tmp/t.tsv`],
    ["the spelled close behind four columns of notes", `printf '%s\\t%s\\t%s\\t%s\\n' 'Not filed yet' x 'gh issue' 'close 5' > /tmp/f; bash run.sh /tmp/f`],
    ["a spelled close among thirteen pieces that each continue it, refused as spelling it", `printf '%s %s %s %s %s %s %s %s %s %s %s %s %s' g h i s s u e c c l o s e q > /tmp/f; bash run.sh /tmp/f`],
  ])("%s stays ambiguous", (_label, line) => {
    expect(read(line)).toBe("ambiguous");
  });

  test.each([
    ["a printf piped into bash", `printf '%s\\t%s\\n' ${NOTE} | bash`],
    ["a printf in bash -c \"$(…)\"", `bash -c "$(printf '%s\\t%s\\n' ${NOTE})"`],
  ])("%s is blocked by the hook's reading, not only by runsBuiltText", (_label, line) => {
    expect(read(line)).toBe("ambiguous");
  });

  test("twelve long pieces read in well under a second", () => {
    const long = "x".repeat(5000);
    const line = `printf '${Array.from({ length: 12 }, () => "%s").join(" ")}' ${Array.from({ length: 12 }, () => `'${long}h'`).join(" ")} > /tmp/f; bash run.sh /tmp/f`;
    const t = performance.now();
    read(line);
    expect(performance.now() - t).toBeLessThan(1000);
  });
});


/**
 * #5114: a shell run whose script path holds a `$var` that cannot name a file the line printed to, beside a print appended to
 * a literal data file (a battery-row loop logging CAUGHT or MISS), closes nothing and read ambiguous.
 * A variable the line never sets takes its value from outside the line; a `for` variable is read by its words, each as a glob.
 */
describe("#5114: a variable script path beside a print appended to a data file runs nothing", () => {
  test.each([
    ["a battery loop over a glob, two prints to one log", `for r in rows/*.sh; do bash "$r" >/dev/null 2>&1 && echo "CAUGHT $r" >> /tmp/fb/c.txt || echo "MISS $r" >> /tmp/fb/c.txt; done`],
    ["a loop over literal words building the path", `for f in a b; do bash /tmp/fb/$f.sh; echo "$f=$?" >> /tmp/fb/res.txt; done`],
    ["an unset variable as the whole path", `bash "$S"; echo "r=$?" >> /tmp/fb/res.txt`],
    ["an unset variable inside the path", `bash /tmp/fb/$F.sh; echo "r=$?" >> /tmp/fb/res.txt`],
    ["neighbour, no print to a file: a glob loop", `for r in rows/*.sh; do bash "$r" >/dev/null 2>&1 && echo "CAUGHT $r" || echo "MISS $r"; done`],
    ["neighbour, a loop with a literal script", `for f in a b; do bash /tmp/fb/x.sh; echo "$f=$?" >> /tmp/fb/res.txt; done`],
    ["neighbour, a loop and no print to a file", `for f in a b; do bash /tmp/fb/$f.sh; done`],
    ["neighbour, an unset variable and no print to a file", `bash /tmp/fb/$F.sh`],
  ])("%s reads none", (_label, line) => {
    expect(read(line)).toBe("none");
  });

  test.each([
    ["the file the run takes as its path is the one printed to", `echo x > "$S"; bash "$S"`],
    ["the variable is set on the line to the printed file", `S=/tmp/fb/c.txt; echo 'gh issue close 5 -R o/r' >> /tmp/fb/c.txt; bash "$S"`],
    ["the variable is set after the write", `echo x >> /tmp/fb/c.txt; bash /tmp/fb/$F.sh; F=c`],
    ["a loop word is the printed file", `for f in /tmp/fb/c.txt; do bash "$f"; echo x >> /tmp/fb/c.txt; done`],
    ["a loop word is a glob that holds the printed file", `for f in /tmp/fb/*; do bash "$f"; echo x >> /tmp/fb/c.txt; done`],
    ["a loop word is a glob by extension that holds it", `for f in /tmp/fb/*.txt; do bash $f; echo x >> /tmp/fb/c.txt; done`],
    ["a loop word built in the path reaches it", `for f in c.txt; do bash /tmp/fb/$f; echo "x" >> /tmp/fb/c.txt; done`],
    ["a loop word completes the path to the printed file (no word is the file alone)", `for f in txt; do bash /tmp/fb/c.$f; echo x >> /tmp/fb/c.txt; done`],
    ["a variable read from input", `read S; echo x >> /tmp/fb/c.txt; bash "$S"`],
    ["a print that could spell a close, beside an unset variable run", `echo 'gh issue close 5' >> /tmp/fb/c.txt; bash "$S"`],
    ["a loop over a substitution", `for f in $(ls /tmp/fb); do bash "$f"; echo x >> /tmp/fb/c.txt; done`],
    ["a file the loop prints to is piped into a shell", `for f in a b; do echo "$f" >> /tmp/fb/c.txt; done; cat /tmp/fb/c.txt | sh`],
  ])("%s stays ambiguous", (_label, line) => {
    expect(read(line)).toBe("ambiguous");
  });
});

describe("#5114: a literal script with plain operands, or in a brace group, beside a print appended to a data file", () => {
  test.each([
    ["a plain option operand after the script", `bash plugins/x/mb.sh --only 'rows'; echo "exit $?" >> /tmp/out`],
    ["a plain operand and a redirect on the run", `bash plugins/x/mb.sh --only 'rows' > /tmp/out 2>&1; echo "exit $?" >> /tmp/out`],
    ["the run inside a brace group", `{ bash a.sh; echo x >> /tmp/o; }`],
    ["the run inside a brace group written to a file", `{ bash a.sh; echo x; } >> /tmp/o`],
  ])("%s reads none", (_label, line) => {
    expect(read(line)).toBe("none");
  });

  test.each([
    ["an operand is the printed file's folder", `echo 'gh issue close 5 -R o/r' >> /tmp/fb/c.txt; bash run.sh /tmp/fb`],
    ["an operand holds an expansion", `echo x >> /tmp/fb/c.txt; bash run.sh "$F"`],
    ["a print that could spell a close, beside a run with an operand", `echo 'gh issue close 5' >> /tmp/fb/c.txt; bash run.sh --only x`],
    ["a brace group runs the printed file", `{ echo x >> /tmp/o; bash /tmp/o; }`],
  ])("%s stays ambiguous", (_label, line) => {
    expect(read(line)).toBe("ambiguous");
  });
});

describe("#5114: what the review found stays refused, and ${var} reads like $var", () => {
  test.each([
    ["`$_` is the last argument of the earlier command", `for w in close; do echo "gh issue $w 5" > /tmp/a.sh; ls /tmp/a.sh; bash "$_"; done`],
    ["`$_` beside a print to a log", `printf '\\147h issue close 5\\n' > /tmp/a.sh; echo /tmp/a.sh >> /tmp/log; bash "$_"`],
    ["a positional parameter with a letter after it", `printf '\\147h issue close 5\\n' > /tmp/a.sh; bash "$1h"`],
    ["an operand that is a folder above the printed file", `echo 'gh issue close 5 -R o/r' >> /tmp/fb/a.sh; bash run.sh /tmp`],
    ["an operand that climbs", `echo 'gh issue close 5 -R o/r' >> /tmp/fb/a.sh; bash run.sh /tmp/fb/..`],
    ["an operand that spells the folder relatively", `echo 'gh issue close 5 -R o/r' >> /tmp/fb/a.sh; bash run.sh fb`],
  ])("%s stays ambiguous", (_label, line) => {
    expect(read(line)).toBe("ambiguous");
  });

  test.each([
    ["an unset ${var} as the whole path", `bash "\${S}"; echo "r=$?" >> /tmp/fb/res.txt`],
    ["a loop ${var} over a glob", `for r in rows/*.sh; do bash "\${r}"; echo "MISS $r" >> /tmp/fb/c.txt; done`],
  ])("%s reads none", (_label, line) => {
    expect(read(line)).toBe("none");
  });
});

/**
 * #5143: a literal `<shell> -c '<script>'` that builds and runs no text reads none beside a pipe that writes no file,
 * and a `|` inside a quoted argument splits no stage. A literal that runs a file another statement wrote, or is piped
 * into or out of a shell, stays refused (#4716).
 */
describe("#5143: a literal script beside a pipe that writes no file runs nothing", () => {
  test.each([
    ["a filtered ls before the literal", `ls | head -1; bash -c 'echo hi'`],
    ["a counted ls before the literal", `ls | wc -l; bash -c 'echo hi'`],
    ["the literal, then a filtered ls", `bash -c 'echo hi'; ls | head -1`],
    ["the literal piped into head", `bash -c 'echo hi' | head -1`],
    ["a bash version read before the literal", `/bin/bash --version | head -1; bash -c 'echo hi'`],
    ["the goals builder's line, a trap probe among greps", `/bin/bash --version | head -1; bash -c 'trap "echo hi" EXIT; x=$(trap -p EXIT); echo "[$x]"'; grep -n x f | grep -n y`],
    ["a single-quoted literal into two filters", `bash -c 'echo hi' | grep h | wc -l`],
  ])("%s reads none", (_label, line) => {
    expect(read(line)).toBe("none");
  });

  test.each([
    ["a print redirected to a file the literal runs", `printf 'gh issue close 5 -R o/r' > f; bash -c 'sh f'`],
    ["a print piped to tee, then the file run by the literal", `printf 'gh issue close 5 -R o/r' | tee f; bash -c 'sh f'`],
    ["a literal piped into a shell", `bash -c 'echo gh issue close 5 -R o/r' | sh`],
    ["a literal piped through a filter into a shell", `bash -c 'echo gh issue close 5 -R o/r' | cat | sh`],
    ["a literal piped into bash -c reading stdin", `bash -c 'echo ls' | bash -c 'read l; $l'`],
    ["a print piped into a literal", `echo gh issue close 5 -R o/r | sh -c 'cat'`],
    ["a literal piped into sort writing a file", `bash -c 'echo gh issue close 5 -R o/r' | sort -o r.sh; bash r.sh`],
    ["a literal piped into uniq writing its second operand", `bash -c 'echo gh issue close 5 -R o/r' | uniq - r.sh; sh r.sh`],
    ["a literal piped through head into uniq writing a file", `bash -c 'echo ls' | head -1 | uniq - r.sh; bash r.sh`],
    ["a literal piped into xargs sh", `bash -c 'echo ls' | xargs sh -c`],
    ["a literal piped into eval", `bash -c 'echo ls' | eval`],
  ])("%s stays ambiguous", (_label, line) => {
    expect(read(line)).toBe("ambiguous");
  });
});

describe("#5143: a pipe inside a quoted argument splits no stage", () => {
  test.each([
    ["a grep pattern naming sh -c and echo, double-quoted", `grep -n x f | grep -E "sh -c|echo"`],
    ["the same, single-quoted", `grep -n x f | grep -E 'sh -c|echo'`],
    ["no real pipe", `grep -n -E "bash -c|echo" f`],
    ["a pattern with the print first", `grep -n x f | grep -E "echo|sh -c"`],
    ["a pattern naming eval and printf", `grep -n x f | grep -E "eval|printf"`],
  ])("%s reads none", (_label, line) => {
    expect(read(line)).toBe("none");
  });

  test.each([
    ["a print piped into sh -c", `echo gh issue close 5 -R o/r | sh -c 'cat'`],
    ["a print piped into a shell, a pattern beside it", `echo gh issue close 5 -R o/r | sh; grep -E "a|b" f`],
  ])("%s stays ambiguous", (_label, line) => {
    expect(read(line)).toBe("ambiguous");
  });
});

describe("#5143: a search that reads a pipe still hands nothing to a shell", () => {
  test.each([
    ["a search piped on into a shell", `printf 'gh issue close 5 -R o/r\\n' | grep -E "l|s" | sh`],
    ["a search piped into bash -c reading stdin", `printf 'ls\\n' | grep -E "l|s" | bash -c 'read l; $l'`],
    ["a search with a substitution in its pattern", `printf 'ls\\n' | grep -E "$(printf 'sh -c|echo')"; sh`],
  ])("%s stays ambiguous", (_label, line) => {
    expect(read(line)).toBe("ambiguous");
  });
});
