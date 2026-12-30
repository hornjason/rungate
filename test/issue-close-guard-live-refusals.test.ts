/**
 * #5313: shapes IssueCloseGuard refused although no `gh` runs on the line, read from the refusals of one 24 h window (counts in the PR).
 * List A is one reduced, hand-written line per shape and per variant (no path, repository or host from a transcript), each expected
 * `none`. List B is thirteen lines, one per shape, with a real close spliced in, each expected to stay refused: a List B line that
 * reads `none` is the stop the helm named (P-072). Rows are literal lines read with `parseCloseTarget`: no network, no login.
 * The words that make a line a close are assembled, so this file's own text is no close.
 */
import { describe, expect, test } from "bun:test";
import { join } from "path";
import { hasCloseStem, parseCloseTarget } from "../hooks/lib/utils";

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
  ["background shell body runs a script, output to an unread file", `cd /t/b && nohup bash -c 'bash plugins/x/run.sh --only "#24: hold"; echo "EXIT $?"' > /tmp/b.out 2>&1 & echo started`],
  ["shell body runs a script, then a loop prints", `nohup bash -c 'bash ./run.sh a b' > b.out 2>&1 & sleep 1; for n in a b; do echo "== $n"; tail -2 b.out; done`],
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
];

describe("#5313 live refusals: List A reads none", () => {
  test("every shape is present", () => {
    expect(LIST_A.length).toBe(18);
    expect(LIST_B.length).toBe(66);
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

/** #5428: with the `gh` wrapper really active (env var and PATH both), the floor is the List B lines that hold a close stem. */
describe("#5428 List B under an active wrapper: the stem lines are the floor", () => {
  const active = { RUNGATE_GH_WRAP: "1", PATH: `${join(import.meta.dir, "..", "hooks", "gh-wrap")}:/usr/bin:/bin` } as unknown as NodeJS.ProcessEnv;
  const stem = hasCloseStem;
  const stemmed = LIST_B.filter(([, line]) => stem(line));
  test("some List B lines hold a stem, and some do not (the split is real)", () => {
    expect(stemmed.length).toBeGreaterThan(10);
    expect(stemmed.length).toBeLessThan(LIST_B.length);
  });
  for (const [name, line] of stemmed) {
    test(`${name}: refused with both set`, () => {
      expect(parseCloseTarget(line, active, false).kind).not.toBe("none");
    });
  }
  for (const [name, line] of LIST_A) {
    test(`List A, ${name}: still none with both set`, () => {
      expect(parseCloseTarget(line, active, false).kind).toBe("none");
    });
  }
});

describe("#5428 the drop is real: List B lines with no stem read none with both set and are refused without it", () => {
  const active = { RUNGATE_GH_WRAP: "1", PATH: `${join(import.meta.dir, "..", "hooks", "gh-wrap")}:/usr/bin:/bin` } as unknown as NodeJS.ProcessEnv;
  const dropped = LIST_B.filter(([, line]) => !hasCloseStem(line) && parseCloseTarget(line, active, false).kind === "none");
  test("at least one such line is dropped, and each was refused with no wrapper", () => {
    expect(dropped.length).toBeGreaterThan(0);
    for (const [, line] of dropped) expect(read(line).kind).not.toBe("none");
  });
});
