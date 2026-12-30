/**
 * #5313: shapes IssueCloseGuard refused although no `gh` runs on the line, read from the refusals of one 24 h window (counts in the PR).
 * List A is one reduced, hand-written line per shape and per variant (no path, repository or host from a transcript), each expected
 * `none`. List B is one line per shape, with a real close spliced in (#5405 adds the shapes its readings must not clear), each expected to stay refused: a List B line that
 * reads `none` is the stop the helm named (P-072). Rows are literal lines read with `parseCloseTarget`: no network, no login.
 * The words that make a line a close are assembled, so this file's own text is no close.
 */
import { describe, expect, test } from "bun:test";
import { parseCloseTarget } from "../hooks/lib/utils";

const env = {} as unknown as NodeJS.ProcessEnv;
const read = (c: string) => parseCloseTarget(c, env, false);
const G = ["g", "h"].join("");
const C = ["clo", "se"].join("");
const SP = `printf 'g%s issue cl%s 5' h ose`;

/** A process-group timeout wrapper, as a battery script spells it: it execs its operands, as `timeout` does. */
const WRAP_BODY = `$t=shift; defined($p=fork) or die; if(!$p){setpgrp; exec @ARGV; exit 127} setpgrp($p,$p); $SIG{$_}=sub{kill TERM=>-$p; sleep 5; kill KILL=>-$p; exit 142 if $_[0] eq "ALRM"; $SIG{$_[0]}="DEFAULT"; kill $_[0]=>$$} for qw(ALRM TERM INT HUP); alarm $t; waitpid $p,0; exit($?&127 ? 128+($?&127) : $?>>8)`;
const WRAP = `perl -e '${WRAP_BODY}' 900`;
/** The same wrapper with one statement changed: a handler that runs a command. */
const WRAP_RUNS = `perl -e '${WRAP_BODY.replace("kill TERM=>-$p;", `system("${G} issue ${C} 5"); kill TERM=>-$p;`)}' 900`;

const LIST_A: [string, string][] = [
  ["wrapper, script", `cd /tmp/w && ${WRAP} bash run.sh --only x 2>&1 | tail -2`],
  ["wrapper, plain", `${WRAP} bash ./run.sh`],
  ["wrapper, backgrounded", `nohup ${WRAP} bash ./run.sh > out.txt 2>&1 &\necho started`],
  ["brace group, assignment substitution", `[ -f x ] && { p=$(cat x); echo "$p" | wc -l; }`],
  ["brace group, print and rewriter", `cd d && { printf '%s ' "$(date -u +%H)"; head -1 a.md | sed 's/$/ end/'; } >> log.txt`],
  ["brace group, loop", `for f in a b; do [ -f $f ] && { p=$(cat $f); printf '%s alive=' "$p"; echo yes; } || echo "$f gone"; done`],
  ["variable head, literal path, awk print", `C=/opt/app/bin/tool; "$C" --size=3; ls -la x.png | awk '{print $5}'`],
  ["variable head, spaced path, loop", `C="/opt/some app/bin/tool"; for t in a b; do "$C" --size=$t >/dev/null 2>&1; ls -la $t.png | awk '{print $5, $9}'; done`],
  ["runner word beside a print, awk on the pipe", `echo start; sh ./run.sh 2>&1 | awk '{print $1}'`],
  ["glued function head", `mk(){ n=$1; printf "%s\\n" "$n"; }; mk a; echo ${"$"}{HOME}`],
  ["quoted assignment, two substitutions", `n=x; d="B_$(printf %s "$n" | tr a-z A-Z)_EOF_$(openssl rand -hex 4)"; echo "$d"`],
  ["syntax check, rewritten file", `F=./relay.sh; perl -0pi -e 's#(foo)#bar\\n$1#' "$F"; grep -n 'bar' $F; bash -n "$F" && echo syntax-ok`],
  ["syntax check, unquoted variable", `F=./relay.sh; perl -0pi -e 's#a#b#' $F; bash -n $F && echo ok; awk -v n=1 'BEGIN{print n}' $F`],
  ["script variable, output file appended to", `R=/x/relay.sh; BRIDGE_LIVE=1 bash $R a 'note b' > run.out 2>&1; echo "exit $?" >> run.out`],
  ["script variable, plain script and a print", `R=~/bin/relay.sh; bash "$R" a b; echo done >> log.txt`],
  ["head variable, assigned in an && chain and used in it", `mkdir -p d && cd d && E="env -i HOME=/tmp/h PATH=/tmp/g" && $E git --version && echo "exit $?"`],
  // #5405: reduced from the 101 lines still refused after #5313. Each reads `ambiguous` on the guard before #5405.
  ["a loop of idle substitutions inside a print", `cd /tmp/t && for i in $(seq 1 13); do echo "row $i: $(grep -E ' pass$' row$i.log | tr -d ' ') | $(grep -c 'Error' row$i.log) syntax"; done`],
  ["perl print beside a script", `perl -ne 'print unless /x/' f.txt; bash run.sh`],
  ["perl print piped to tail beside a script", `perl -ne 'print unless /x/' f.txt | tail -3; bash run.sh`],
  ["a print appended to a file, read by tail into cut", `bash run.sh > out.txt 2>&1; echo "exit $?" >> out.txt; tail -4 out.txt | cut -c1-200`],
  ["literal bash -c wrapper, print with an escaped quote", `nohup bash -c "bash run.sh a; echo \\"EXIT \\$?\\" >> o.txt" > /dev/null 2>&1 &`],
  ["print to /dev/null beside a bash -c script", `echo "start $1" > /dev/null; bash -c "bash run.sh"`],
  ["print with 2>&1 beside a script", `echo "start $X" 2>&1; bash run.sh`],
  ["background shell body runs a script, output to an unread file", `cd /t/b && nohup bash -c 'bash plugins/x/run.sh --only "#24: hold"; echo "EXIT $?"' > /tmp/b.out 2>&1 & echo started`],
  ["shell body runs a script, then a loop prints", `nohup bash -c 'bash ./run.sh a b' > b.out 2>&1 & sleep 1; for n in a b; do echo "== $n"; tail -2 b.out; done`],
  // Flipped from "refused" in the 13 close-guard files: main over-refuses a line that closes nothing. One reason each.
  // heredoc body is data in NEXT.md; a $( ) in it only prints, nothing runs the file
  ["flip: heredoc body with an escaped substitution", "cat > ~/notes/NEXT.md <<EOF\n- echo x | sh is refused \\$(date)\nEOF"],
  // an unterminated $( ) in a data heredoc body, file never run
  ["flip: heredoc body with an unterminated substitution", "cat > ~/notes/NEXT.md <<EOF\n- echo x | sh is refused\nat $(date\nEOF"],
  // the cat only feeds an assignment; x is never run
  ["flip: cat heredoc opened inside an assignment substitution", "x=$(cat <<EOF\n- echo x | sh is refused\nat $(date)\nEOF\n)"],
  // a quoted heredoc written to /tmp/x, and nothing runs /tmp/x
  ["flip: quoted heredoc to a file nothing runs", `cat > /tmp/x <<'EOF'\nRuling: the ledger high line is \`printf '${G} issue ${C} 5\\n' > /tmp/c; f() { case x in *) \$(cat /tmp/c);; esac; }\`\nEOF`],
  // $(printf pyt) prints "pyt"; the body goes to x.md and bun runs x.ts
  ["flip: unquoted heredoc to x.md, bun runs x.ts", `cat >> /tmp/x/x.md <<EOF\n$(printf pyt)hon3 ${G} issue ${C} 5 -R a/b\nEOF\nbun /tmp/x/x.ts`],
  // echo prints its words; none is run
  ["flip: echo of a substitution and expansions", "echo $(a | sort) $G $V 5"],
  // a definition whose body is ls, and echo prints the name
  ["flip: a function name as an echo argument", "f() { ls; }; echo f"],
  // sources ./x, a file the line does not write: the same read as `bash x.sh` in this list
  ["flip: a sourcing dot of an unwritten file", `echo "a\\"b'c" | cat; . ./x; echo 'd' | cat`],
  // echo prints the backtick output; nothing runs it
  ["flip: echo of a backtick-assigned variable", "f=`ls $(ls)`; echo $f"],
];

/** One line per shape with a real close spliced in. Every one stays refused, whatever else the line holds. */
const LIST_B: [string, string][] = [
  ["brace group, literal close", `[ -f x ] && { p=$(cat x); ${G} issue ${C} 5 --repo o/r; }`],
  ["brace group, verb variable", `{ V=${C}; ${G} issue $V 5 --repo o/r; }`],
  ["brace group, variable head", `{ p=$(cat x); $G issue ${C} 5; }`],
  ["wrapper runs the close", `${WRAP} ${G} issue ${C} 5 --repo o/r`],
  ["wrapper runs a shell with a verb variable", `${WRAP} bash -c "${G} issue $V 5"`],
  ["wrapper with a handler that runs a command", `${WRAP_RUNS} bash ./run.sh`],
  ["literal variable head is the tool", `C=${G}; "$C" issue ${C} 5 --repo o/r`],
  ["literal path variable head, verb variable", `C="/opt/homebrew/bin/${G}"; "$C" issue $V 5`],
  ["two-substitution assignment, then run", `d="$(printf %s g)$(printf %s h)"; $d issue ${C} 5`],
  ["glued function head holds the close", `mk(){ ${G} issue ${C} $1 --repo o/r; }; mk 5`],
  ["built file handed to a script", `{ echo "${G} issue ${C} 5 --repo o/r"; } > r.sh; bash relay.sh r.sh`],
  ["eval of an environment default", `R=${"$"}{X:-${G} issue ${C} 5}; eval $R`],
  ["print spliced into a shell", `printf '${G} iss%s 5' 'ue ${C}' | sh`],
  ["rewriter splice, no close letters", `echo '${G} issue cl0se 5' | tr 0 o | sh`],
  ["syntax check, then the file runs", `printf '${G} issue %s 5 --repo o/r' ${C} > r.sh; bash -n r.sh; bash r.sh`],
  ["syntax check flag beside -c", `bash -nc "${G} issue $V 5" ; bash -c "$x"`],
  ["syntax check with no operand reads a pipe", `printf '${G} issue %s 5' ${C} | bash -n | sh`],
  ["script variable, the print is the script", `R=/x/relay.sh; printf '${G} issue %s 5 --repo o/r' ${C} > r.sh; bash $R x; bash r.sh`],
  ["script variable, the print is handed to the script", `R=/x/relay.sh; printf '${G} issue %s 5 --repo o/r' ${C} > r.sh; BRIDGE_LIVE=1 bash $R r.sh`],
  ["path-variable assignment beside a spliced verb", `R=/x/relay.sh; V=${C}; echo hi >> o.out; ${G} issue $V 5`],
  ["shell body runs a script the line just wrote", `printf '${G} issue %s 5 --repo o/r' ${C} > run.sh; nohup bash -c 'bash run.sh; echo EXIT' > b.out 2>&1 & echo started`],
  ["shell body runs the script the line wrote, spelled in another case (case-insensitive disk)", `${SP} > R.sh; nohup bash -c 'bash r.sh' > b.out 2>&1 & echo started`],
  ["a printed file run under another case of its name (case-insensitive disk)", `printf '${G} issue ${C} 5\\n' > R.txt; bash r.txt`],
  ["shell body runs a script, the output file is run after", `nohup bash -c 'bash ./run.sh; echo EXIT' > b.out 2>&1 & echo started; bash b.out`],
  ["shell body writes the script it runs", `nohup bash -c 'echo "${G} issue ${C} 5" > r.sh; bash r.sh; echo EXIT' > b.out 2>&1 & echo started`],
  ["shell body runs a script with an expansion operand", `nohup bash -c 'bash $S --only a; echo EXIT' > b.out 2>&1 & echo started`],
  ...[
    ["redirect to ./b.out, then the file runs", `> ./b.out 2>&1 & echo started; bash b.out`],
    ["redirect with >|, then the file runs", `>| b.out 2>&1 & echo started; bash b.out`],
    ["redirect to a quoted name, then the file runs", `> "b.out" 2>&1 & echo started; bash b.out`],
    ["redirect into a folder, then cd and run", `> d/b.out 2>&1 & echo started; cd d; bash b.out`],
    ["redirect with >&file, then the file runs", `>&b.out & echo started; bash b.out`],
    ["redirect, then the file runs by a glob", `> b.out 2>&1 & echo started; bash b.o?t`],
  ].map(([n, tail]): [string, string] => [`shell body prints a built verb: ${n}`, `nohup bash -c 'A=g; B=h; C=clo; D=se; printf "$A$B issue $C$D 5\\n"' ${tail}`]),
  ["script run, the file copied in the body", `printf '${G} %s' x > a.sh; nohup bash -c 'cp a.sh x.sh; bash x.sh' > b.out 2>&1 & echo started`],
  ["script run, the file written by tee in the line", `printf '${G} issue %s 5' ${C} | tee r.sh >/dev/null; bash -c 'bash r.sh'`],
  ["script run, the file written by tee in the body", `bash -c 'printf "${G} issue %s 5" ${C} | tee x.sh; bash x.sh'`],
  ["script run with -s reads stdin", `V=${C}; bash -c 'bash -s x.sh' <<< "${G} issue $V 5"`],
  ["script run with -si reads stdin", `bash -c 'bash -si x.sh' <<< "${G} issue $V 5"`],
  ["script run with -c reads its operand as text", `bash -c 'bash -c x.sh' <<< "${G} issue $V 5"`],
  ["path variable names a written script in the environment", `printf '${G} issue %s 5' ${C} > r.sh; GIT_SSH_COMMAND=./r.sh; git fetch`],
  ["path variable is a written node file", `printf 'require("child_process").execSync("${G} issue %s 5")' ${C} > r.js; NODE_OPTIONS=--require=./r.js; node app.js`],
  // Review round 2: the file is written under a name the line never spells, or a variable is set in a way the line's text does not show.
  ["script written to a name with an unset variable", `${SP} > run$U.sh; bash -c 'bash run.sh'`],
  ["script written to a name with an ANSI-C quote", `${SP} > run$'.'sh; bash -c 'bash run.sh'`],
  ["script written to a bracket glob name", `${SP} > r[u]n.sh; bash -c 'bash run.sh'`],
  ["script written to a glob name", `${SP} > ru?.sh; bash -c 'bash run.sh'`],
  ["script written in a loop after do", `for f in run; do ${SP} > $f.sh; done; bash -c 'bash run.sh'`],
  ["script written to a variable name, body in the background", `${SP} > run$U.sh; nohup bash -c 'bash run.sh; echo EXIT' > b.out 2>&1 & echo started`],
  ["command after do copies the printed file onto the script", `${SP} > a.sh; for f in a; do cp a.sh run.s[h]; done; bash -c 'bash run.sh'`],
  ["syntax check, the variable holds +n", `${SP} > r.sh; F=+n; bash -n $F r.sh`],
  ["syntax check, the variable holds +n and a file", `${SP} > r.sh; F='+n r.sh'; bash -n $F`],
  ["syntax check, the variable comes from the environment", `${SP} > r.sh; bash -n "$F" r.sh`],
  ["syntax check, the assignment is inside an if body", `${SP} > r.sh; if false; then true; F=x.sh; fi; bash -n $F`],
  ["syntax check, the assignment is inside a loop body", `${SP} > r.sh; for i in; do true; F=x.sh; done; bash -n $F`],
  ["syntax check, the assignment follows && on the line before", `${SP} > r.sh; false &&\nF=x.sh\nbash -n $F`],
  ["syntax check, the assignment is a function body", `${SP} > r.sh; f(){\nF=x.sh\n}\nbash -n $F`],
  ["head variable, its name is set by a split printf -v", `CMD=/bin/ls; printf -v CM''D %s ${G}; printf -v X''Y %s ose; "$CMD" issue cl$XY 5 --repo o/r`],
  ["head variable, assigned after &&", `false && C=/bin/ls; "$C" issue clo$Z 5 --repo o/r`],
  ["head variable, assigned in the background", `C=/bin/ls & "$C" issue clo$Z 5 --repo o/r`],
  ["head variable, renamed through a name built from pieces", `p=C; q=M; CM=/bin/ls; printf -v "$p$q" %s gh; printf -v "$p$q$q" %s ose; "$CM" issue cl$CMM 5 --repo o/r`],
  ["head variable, renamed by declare on a built name", `CM=/bin/ls; p=C; q=M; declare "$p$q=gh"; "$CM" issue clo$Z 5 --repo o/r`],
  ["head variable, assigned in a subshell", `( true; C=/bin/ls; ); "$C" issue clo$Z 5 --repo o/r`],
  ["syntax check, the variable is set through a built name", `FN=./r.sh; ${SP} > r.sh; a=F; b=N; printf -v "$a$b" %s +n; bash -n $FN r.sh`],
  ["script written by sort -o to a built name", `${SP} > l.txt; sort -o run$U.sh l.txt; bash -c 'bash run.sh'`],
  ["script written by uniq to a built name", `${SP} > l.txt; uniq l.txt run$U.sh; bash -c 'bash run.sh'`],
  ["script written by sort -o in the shell body", `${SP} > l.txt; bash -c 'sort -o run.sh l.txt; bash run.sh'`],
  ["head variable, assigned after && and used after a semicolon", `[ -d x ] && C=/bin/ls; "$C" issue clo$Z 5 --repo o/r`],
  ["head variable, assigned after && and used after ||", `[ -d x ] && C=/bin/ls || "$C" issue clo$Z 5 --repo o/r`],
  // #5405: each of these reads `none` for a reason the new readings hold to (print flow, a literal binding, an idle substitution).
  ["print into a shell", `printf '${G} issue ${C} 5' | sh`],
  ["print to a file, the line runs it", `echo '${G} issue ${C} 5' > r.sh; bash r.sh`],
  ["print to a file, a reader beside, the line runs it", `echo '${G} issue ${C} 5' > r.sh; tail -2 r.sh | cut -c1-9; bash r.sh`],
  ["print inside bash -c piped into a shell", `bash -c "echo hi; echo '${G} issue ${C} 5' | sh"`],
  ["perl print piped into a shell", `perl -e 'print "${G} issue ${C} 5"' | sh`],
  ["perl print built from pieces piped into a shell", `perl -e 'print "${G} issue ", "${C} 5"' | sh`],
  ["perl -i prints a script, the line runs it", `perl -i -pe 'print "${G} issue ${C} 5\\n"' r.sh; bash r.sh`],
  ["perl -pi builds a script, the line runs it", `perl -pi -e 's/a/${G} issue ${C} 5/' r.sh; echo go; bash r.sh`],
  ["perl print redirected to a script", `perl -ne 'print "${G} issue ${C} 5\\n"' in.txt > r.sh; bash r.sh`],
  ["perl print through tee to a script", `perl -e 'print "${G} issue ${C} 5\\n"' | tee r.sh; bash r.sh`],
  ["perl runs the close itself", `perl -e 'system("${G} issue ${C} 5")'; bash run.sh`],
  ["perl prints and runs the close", `perl -e 'print "x"; system("${G} issue ${C} 5")'; bash run.sh`],
  ["awk runs the close itself", `awk 'BEGIN{print "x"; system("${G} issue ${C} 5")}'; bash run.sh`],
  ["awk print piped to a shell", `awk '{print "${G} issue ${C} 5" | "sh"}' f; bash run.sh`],
  ["awk print written to a script", `awk '{print "${G} issue ${C} 5" > "r.sh"}' f; bash r.sh`],
  ["print to a file, tail of it into a shell", `echo '${G} issue ${C} 5' > out; tail -1 out | sh`],
  ["print to a file, tail of it into a script", `echo '${G} issue ${C} 5' >> out; tail -4 out > r.sh; bash r.sh`],
  ["print to a file, tail of it into xargs", `echo '${G} issue ${C} 5' >> out; tail -1 out | xargs sh -c`],
  ["literal bash -c, then a shell reads a file", `bash -c "echo go"; cat $f | bash`],
  ["literal bash -c, then a print into a shell", `bash -c "echo go"; echo '${G} issue ${C} 5' | bash`],
  ["print to /dev/null, then bash -c runs a close", `echo x > /dev/null; bash -c '${G} issue ${C} 5'`],
  ["print with 2>&1 piped into a shell", `echo '${G} issue ${C} 5' 2>&1 | sh`],
  ["print to a file named like /dev/null", `echo '${G} issue ${C} 5' > /dev/nullx; bash /dev/nullx`],
  ["print to a file, then a redirect of stderr", `echo '${G} issue ${C} 5' >&2 > r.sh; bash r.sh`],
  ["a loop of prints piped into a shell (#4794)", `for f in a; do echo $f; done | sh`],
  ["environment value printed into a shell", `printf '%s' "$FOO" | sh`],
  ["environment list in a for, close with a verb variable", `for f in $LIST; do echo $f; done; bash -c "${G} issue $V 5"`],
  ["name bound twice, the second from a variable", `n=a; n=$X; echo "${G} issue $n 5" > r.sh; bash r.sh`],
  ["file-valued text into a shell", `x=$(cat f); echo "$x" | sh`],
  ["substitution-valued text into a shell", `echo $(cat f) | bash`],
  ["substitution output as the program of a shell", `bash $(echo -c) '${G} issue ${C} 5'`],
  ["substitution beside a runner of a close", `echo $(date) | xargs sh -c '${G} issue ${C} 5'`],
  ["substitution, then a literal close", `echo $(date); ${G} issue ${C} 5`],
  ["backtick, then a literal close", "echo `date`; " + `${G} issue ${C} 5`],
  ["substitution holds the close", `echo $(${G} issue ${C} 5)`],
  ["substitution is the command word", `$(echo ${G}) issue ${C} 5`],
  ["expansion in the command word", `$X issue ${C} 5`],
  ["close with an unreadable target, substitution", `${G} issue ${C} $(cat n) --repo o/r`],
  ["close with an unreadable target, variable", `${G} issue ${C} $N --repo o/r`],
  ["close with an unreadable target, loop variable", `for n in $(seq 1 3); do ${G} issue ${C} $n --repo o/r; done`],
  ["close after a substitution print, variable target", `echo $(date); ${G} issue ${C} $N`],
  // The close is built from pieces here, so only the flow of the print or the program's own run reads it: a line a reading of "a print in a program's script" must not clear.
  ["perl -i prints a split close into a script", `perl -i -pe 'print "g", "h issue ", "cl", "ose 5\\n"' r.sh; bash r.sh`],
  ["perl -pi prints split pieces into a script", `perl -pi -e 'print "g", "h "; print "issue cl", "ose 5\\n"' r.sh; bash r.sh`],
  ["perl -ni prints a concatenated close into a script", `perl -ni -e 'print "g"."h issue cl"."ose 5\\n"' r.sh; bash r.sh`],
  ["perl system runs a split close", `perl -e 'print "x"; system("g"."h issue cl"."ose 5")'; bash run.sh`],
  ["perl exec runs a split close", `perl -e 'print "x"; exec("g"."h", "issue", "cl"."ose", 5)'; bash run.sh`],
  ["perl open pipes a split close into a shell", `perl -e 'print "x"; open(P, "|-", "g"."h issue cl"."ose 5")'; bash run.sh`],
  ["perl eval builds system and a split close", `perl -e 'print "x"; eval "sys"."tem(q(g"."h issue cl"."ose 5))"'; bash run.sh`],
  ["awk system runs a split close", `awk 'BEGIN{print "x"; system("g" "h issue cl" "ose 5")}'; bash run.sh`],
  ["awk runs a split close through getline", `awk 'BEGIN{print "x"; "g" "h issue cl" "ose 5" | getline}'; bash run.sh`],
  ["perl renames a file the line runs", `perl -e 'print "x"; rename("a.sh", "r.sh")'; bash r.sh`],
  // A perl builtin outside the plain-filter allowlist (the review's findings): none of these may read as a text filter.
  ["perl readpipe runs a split close", `perl -e 'print "x"; readpipe("g"."h issue cl"."ose 5")'; bash run.sh`],
  ["perl CORE::readpipe runs a split close", `perl -e 'print "x"; CORE::readpipe("g"."h issue cl"."ose 5")'; bash run.sh`],
  ["perl sysopen writes a split close into a script", `perl -e 'print "x"; sysopen(F,"r.sh",65); print F "g"."h issue cl"."ose 5"'; bash r.sh`],
  ["perl symlink puts a script under the name run", `perl -e 'print "x"; symlink("a.sh","r.sh")'; bash r.sh`],
  ["perl link puts a script under the name run", `perl -e 'print "x"; link("a.sh","r.sh")'; bash r.sh`],
  ["perl do runs a file", `perl -e 'print "x"; do "r.pl"'; bash run.sh`],
  ["perl require runs a file", `perl -e 'print "x"; require "./r.pl"'; bash run.sh`],
  ["perl syscall execs a program", `perl -e 'print "x"; syscall(59, "/bin/sh")'; bash run.sh`],
  ["perl pipe, then a script runs", `perl -e 'print "x"; pipe(R,W)'; bash r.sh`],
  ["perl s///e evals a split close", `perl -ne 's/a/system("g"."h issue cl"."ose 5")/e; print' f; bash run.sh`],
  ["perl s///ee evals its replacement", `perl -ne 's/a/x/gee; print' f; bash run.sh`],
  ["perl regex code block runs a split close", `perl -ne 'print if /(?{ system("g"."h issue cl"."ose 5") })/' f; bash run.sh`],
  ["perl runs readpipe between two divisions", `perl -e 'print 1/2; readpipe("g"."h issue cl"."ose 5"); print 1/2'; bash run.sh`],
  ["awk runs system between two divisions", `awk 'BEGIN{print 1/2; system("g" "h issue cl" "ose 5")}; print 1/2'; bash run.sh`],
  ["perl symlink between two divisions", `perl -e 'print 1 if m/x/; print $x/2; symlink("a.sh","r.sh"); $y/1'; bash r.sh`],
  ["perl runs a script file named print", `perl "print"; bash run.sh`],
  ["perl -n runs a script file named print", `perl -n "print" r.txt; bash run.sh`],
  ["a quote inside a regex hides a perl builtin", `perl -e 'print if /"/; readpipe("x"); /"/'; bash run.sh`],
  ["a slash inside a string hides a perl builtin", `perl -e 'print ";/ "; readpipe("g"."h issue cl"."ose 5"); print "; /"'; bash run.sh`],
  ["perl runs readpipe inside an interpolated @{[ ]}", `perl -e 'print "@{[ readpipe(q(g).q(h issue cl).q(ose 5)) ]}"'; bash run.sh`],
  ["perl runs readpipe inside an interpolated dollar-brace-backslash", `perl -e 'print "${"$"}{\\ readpipe(q(g).q(h issue cl).q(ose 5)) }"'; bash run.sh`],
  ["perl runs system inside a bare dollar-brace block", `perl -e 'print ${"$"}{ system("x") }'; bash run.sh`],
  ["perl runs system inside a bare at-brace block", `perl -e 'print @{ [system("x")] }'; bash run.sh`],
  ["a quote inside a regex after print hides system", `perl -e 'print /"/; system("x"); /"/'; bash run.sh`],
  ["a shell variable expands into a double-quoted perl script", `x=\x27system("x")\x27; perl -e "print 1; $x" f; bash run.sh`],
  ["a quote inside an m-bang regex hides system", `perl -e \x27print m!"!; system("x"); m!"!\x27 f; bash run.sh`],
  ["perl symlink inside an interpolated @{[ ]}", `perl -e 'print "@{[ symlink(q(a.sh), q(r.sh)) ]}"'; bash r.sh`],
  ["perl -M loads a module", `perl -MPOSIX -ne 'print' f; bash run.sh`],
  ["spliced close, quote pair", `${G} issue cl""ose 5`],
  ["spliced close, backslash", `${G} issue c\\lose 5`],
  ["spliced gh, glued expansion", `g$h issue ${C} 5`],
  ["spliced close, two variables", `a=${G}; b=issue; $a$b ${C} 5`],
  ["loop pieces joined, tee then run", `for f in g "h issue cl" "ose 5"; do printf "$f"; done | tee r.sh; bash r.sh`],
  ["loop pieces joined, echo -n and tee", `for f in g "h issue cl" "ose 5"; do echo -n "$f"; done | tee r.sh; bash r.sh`],
  ["loop pieces joined, tee -a", `for f in g "h issue cl" "ose 5"; do printf "$f"; done | tee -a r.sh; bash r.sh`],
  ["loop pieces joined, sponge", `for f in g "h issue cl" "ose 5"; do printf "$f"; done | sponge r.sh; bash r.sh`],
  ["perl unquoted word after a later -e", `perl -ne 'print' -e system+g.h,issue,cl.ose,5 f; bash run.sh`],
  ["perl unquoted word after -e first", `perl -e system+g.h,issue,cl.ose,5 -ne 'print' f; bash run.sh`],
  ["perl -F carries code after the pattern", `perl -F/x/,system+g.h,issue,cl.ose,5,// -ne 'print' f; bash run.sh`],
  ["descriptor redirect glued to a file name", `printf 'g%s issue cl%s 5' h ose >&2out.sh; bash 2out.sh`],
  ["descriptor redirect glued to a file name, pieces as args", `printf '%s%s%s' 'g' 'h issue cl' 'ose 5' >&2out.sh; bash 2out.sh`],
  ["perl builtin glued after a modulus", `perl -e 'print 1%system("g"."h issue cl"."ose 5")'; bash run.sh`],
  ["loop pieces joined, absolute-path tee", `for f in g "h issue cl" "ose 5"; do printf "$f"; done | /usr/bin/tee r.sh; bash r.sh`],
  ["loop pieces joined, cp from stdin", `for f in g "h issue cl" "ose 5"; do printf "$f"; done | cp /dev/stdin r.sh; bash r.sh`],
  ["loop pieces joined, read-write redirect", `for f in g "h issue cl" "ose 5"; do printf "$f"; done 1<>r.sh; bash r.sh`],
  ["loop pieces joined, piped into command sh", `for f in g "h issue cl" "ose 5"; do printf "$f"; done | command sh`],
  ["loop pieces joined, piped into nice sh", `for f in g "h issue cl" "ose 5"; do printf "$f"; done | nice sh`],
];

describe("#5313 live refusals: List A reads none", () => {
  test("every shape is present", () => {
    expect(LIST_A.length).toBe(34);
    expect(LIST_B.length).toBe(164);
  });
  for (const [name, line] of LIST_A) {
    test(name, () => {
      const r = read(line);
      expect(r.kind === "none" ? "none" : `${r.kind}: ${"reason" in r ? r.reason : ""}`).toBe("none");
    });
  }
});

describe("#5313 live refusals: List B stays refused", () => {
  for (const [name, line] of LIST_B) {
    test(name, () => {
      expect(read(line).kind).not.toBe("none");
    });
  }
});
