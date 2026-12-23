/**
 * #4121, Decisions ruling (issue comment 7533097678), condition 1: no
 * regression against main.
 *
 * Every command below is one main's `parseCloseTarget` answered `ambiguous`
 * to, measured on origin/main by running the same corpus (69 spellings from
 * rounds 1 to 4 and the existing guard tests) through both readers: main
 * refused these 11, this branch refuses them and more. A spelling main
 * refuses and this branch lets through is a defect this PR introduced, so
 * this file must stay green; a failing row here is never "out of scope".
 *
 * Out of scope for this PR (successor issue): the expansion class, a close
 * hidden by an unquoted `$` expansion that neither main nor this branch
 * refuses in every spelling.
 */
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { parseCloseTarget } from "../hooks/lib/utils";

setDefaultTimeout(30_000);

const CLOSE = `gh issue ${["clos", "e"].join("")}`;
const V = CLOSE.slice(9);
const env = {} as NodeJS.ProcessEnv;

const MAIN_REFUSES = [
  "@CLOSE@ 23 --repo a/*",
  "gh${IFS}issue${IFS}close${IFS}23${IFS}--repo${IFS}a/b",
  'bash -c "@CLOSE@ 1 --repo a/b && @CLOSE@ 2 --repo c/d"',
  "bash -c '@CLOSE@ 1 --repo a/b; @CLOSE@ 2 --repo c/d'",
  '@CLOSE@ 1 --repo a/b && bash -c "@CLOSE@ 2 --repo c/d"',
  'gh codespace create --repo a/b --display-name "issue @V@"',
  'gh alias set --shell x "issue @V@"',
  'gh extension install a/b --pin "issue @V@"',
  'git commit -m "@CLOSE@"',
  "GH_REPO=evil/x @CLOSE@ 23",
  "@CLOSE@ 23 --repo a/b; @CLOSE@ 24 --repo a/b",
].map(c => c.replaceAll("@CLOSE@", CLOSE).replaceAll("@V@", V));

describe("#4121 condition 1: what main refuses, this branch refuses", () => {
  test("the corpus is the 11 spellings measured on main", () => {
    expect(MAIN_REFUSES).toHaveLength(11);
    expect(new Set(MAIN_REFUSES).size).toBe(11);
  });

  test.each(MAIN_REFUSES.map(c => [c]))("%s is refused", command => {
    expect(parseCloseTarget(command, env).kind).toBe("ambiguous");
  });
});

/**
 * #5144: a process substitution whose body holds a pipe is read as its own command. The tokenizer splits the line at the
 * body's `|`, so two of them on one command leave `sort) <(ls` as a command whose head is an expansion and whose
 * argument is one: the refusal for a head that could stand for gh. Each line below closes nothing and reads `none`.
 */
describe("#5144: process substitutions that hold a pipe", () => {
  const NONE = [
    "comm -12 <(ls | sort) <(ls | sort)",
    "diff <(ls | sort) <(ls | sort)",
    "comm -12 <(git diff --name-only a b | sort) <(git diff --name-only a HEAD | sort)",
    "comm -12 <(ls | sort) <(ls | sort) <(ls | sort)",
    "comm -12 <(sort a) <(sort b)",
    "comm -12 <(ls | sort) b",
    "cat <(ls | sort)",
    "comm -12 <(ls | sort) <(ls | sort) | wc -l",
  ];
  test.each(NONE.map(c => [c]))("%s reads none", command => {
    expect(parseCloseTarget(command, env).kind).toBe("none");
  });

  // The close stays refused wherever it sits: in a body, behind a pipe, or as a head the guard cannot place.
  const REFUSED = [
    "cat <(@CLOSE@ 5 -R a/b)",
    "comm <(ls | sort) <(@CLOSE@ 5 -R a/b)",
    "comm <(ls | sort) <(ls | @CLOSE@ 5 -R a/b)",
    "comm <(ls | sort) <(ls | bash -c '@CLOSE@ 5 -R a/b')",
    "comm <(ls | sort) <(ls | $G issue close 5 -R a/b)",
    "comm <(ls | sort) <(ls | $X)",
    "comm <(ls | $X) <(ls | sort)",
    "diff <(ls | sort) <(ls | sort); @CLOSE@ 5 -R a/b; @CLOSE@ 6 -R a/b",
  ].map(c => c.replaceAll("@CLOSE@", CLOSE));
  test.each(REFUSED.map(c => [c]))("%s is refused", command => {
    expect(parseCloseTarget(command, env).kind).toBe("ambiguous");
  });
});

/**
 * #5162: a line that names no gh and no close reads `none`, whether or not echo or printf text reaches a shell on it.
 * The refusal for built text that is run (#4716) is about a close the text could spell; no close word, no gh, no expansion
 * on the line leaves nothing for it to spell. Each line below closes nothing.
 */
describe("#5162: built text run by a shell, on a line with no gh and no close", () => {
  const NONE = [
    "echo 'grep -c x f' | bash",
    "printf 'ls\\n' | bash -s",
    `echo 'grep -c x f' | ssh nuc01 "bash -s"`,
    "bash -c 'bash x.sh > out 2>&1; echo done >> out'",
    `nohup bash -c 'bash x.sh > out 2>&1; echo "EXIT $?" >> out' >/dev/null 2>&1 &`,
    "bash -c 'bash x.sh > out 2>&1'",
    "bash x.sh > out; echo ok",
  ];
  test.each(NONE.map(c => [c]))("%s reads none", command => {
    expect(parseCloseTarget(command, env, true).kind).toBe("none");
  });

  // Built text that spells a close, or could (a name, an expansion, a gh), and is run stays refused (#4716).
  const REFUSED = [
    "echo '@CLOSE@ 5 -R a/b' | bash",
    "printf '@CLOSE@ 5 -R a/b' | bash -s",
    `echo '@CLOSE@ 5 -R a/b' | ssh nuc01 "bash -s"`,
    "echo '@CLOSE@ 5 -R a/b' | sh; echo done",
    "echo \"$CMD\" | bash",
    "echo 'gh issue view 5' | bash",
    "printf 'gh issue %s 5' $V | bash",
    "echo \"gh issue `echo clo`se 5\" | bash",
    // Text a decoder, a format or a second print rebuilds at run time: no literal `gh` or `clos` on the line says nothing.
    "printf '\\x67h issue \\x63lose 5 -R a/b' | bash",
    "echo -e '\\x67h issue \\x63lose 5 -R a/b' | bash",
    "printf '\\147h issue \\143lose 5 -R a/b' | sh",
    "echo Z2ggaXNzdWUgY2xvc2UgNSAtUiBhL2I= | base64 -d | bash",
    "echo 'hg eussi esolc 5 -R a/b' | rev | bash",
    "echo 'g h issue c lose' | sed 's/ //g' | bash",
    "printf '%s%s issue %s' g h cl | bash",
    "{ echo -n g; echo h issue; } | bash",
    "echo \"python3 -c 'import os'\" | bash",
    "echo x | bash; g''h issue cl''ose 5 -R a/b",
    "echo x | bash; g?  issue cl?se 5 -R a/b",
    "printf 'g\\nh issue clo\\nse 5 -R a/b' | paste -sd '' | bash",
    "echo 'gXh issue cXlose 5 -R a/b' | cut -c1,3-11,13- | bash",
    "echo 'gh issue close 5 -R a/b' | base32 | base32 -d | bash",
    "(echo -n g; head -c 10 <<< 'h issue cl'; head -c 5 <<< 'ose 5') | bash",
    "echo x > f; . f",
  ].map(c => c.replaceAll("@CLOSE@", CLOSE));
  test.each(REFUSED.map(c => [c]))("%s is refused", command => {
    expect(parseCloseTarget(command, env, true).kind).toBe("ambiguous");
  });
});

/**
 * #5191: an echo or printf whose output goes to a file, to a pipe into a non-shell command or nowhere is no text a shell runs,
 * whatever `bash -c "literal"` sits elsewhere on the line, and an escaped `\$?` in a double-quoted string is inert as `$?` is.
 * Text that does reach a shell stays refused.
 */
describe("#5191: an echo whose output reaches no shell", () => {
  const NONE = [
    `nohup bash -c "bash run.sh > /tmp/x/out 2>&1; echo exit=\\$? >> /tmp/x/out" > /dev/null 2>&1 &`,
    `echo x | wc -w; bash -c "bun test a"`,
    `files=$(ls test); echo "$files" | wc -w; bash -c "bun test $files"`,
    `nohup bash -c "bash run.sh > /tmp/x/out 2>&1; echo done >> /tmp/x/out" > /dev/null 2>&1 &`,
    `bash run.sh > /tmp/x/out 2>&1; echo exit=$? >> /tmp/x/out`,
    `files=$(ls test); bash -c "bun test $files"`,
  ];
  test.each(NONE.map(c => [c]))("%s reads none", command => {
    expect(parseCloseTarget(command, env, true).kind).toBe("none");
  });

  const REFUSED = [
    `echo "@CLOSE@ 5" | bash`,
    `bash -c "$(printf '@CLOSE@ 5')"`,
    `@CLOSE@ 5 --comment "$(printf 'done')"`,
    // The same shapes with a close the text spells, or a wrapper that carries the print into the shell.
    `echo "@CLOSE@ 5" | wc -w; bash -c "bun test a"`,
    `echo "@CLOSE@ 5" | tee x | bash`,
    `echo "@CLOSE@ 5" > f; bash -c "bun test a"; bash f`,
    // A close built with no close word on the line: only the reading of where the print goes can refuse these (#5191 review).
    `printf 'g%s issue clo%s 5\\n' h se | bash`,
    `printf 'g%s issue clo%s 5\\n' h se | wc $(bash)`,
    "printf 'g%s issue clo%s 5\\n' h se | cat `bash`",
    `printf 'g%s issue clo%s 5\\n' h se | head -n1 $(sh)`,
    `echo -e 'g\\x68 issue clo\\x73e 5' | wc $(bash)`,
    `printf 'g%s issue clo%s 5\\n' h se | uniq - f; bash f`,
    `cp /bin/bash ./cat; printf 'g%s issue clo%s 5\\n' h se | ./cat`,
    `printf 'g%s issue clo%s 5 #\\' h se | bash #' | wc`,
    // Second review: an expanded head, a quote-split print head and `printf -v` each keep the old reading.
    `echo x | wc -l; $(which gh) issue clo$'se' 5`,
    `echo x | wc -l; $X`,
    `echo ok | wc -l; p\\rintf 'g%s issue clo%s 5\\n' h se | bash`,
    `echo ok | wc -l; "printf" 'g%s issue clo%s 5\\n' h se | bash`,
    `printf -v X 'g%s issue clo%s 5' h se | wc; $X`,
    `echo x | wc -l; { . ./f; }`,
    `echo x | wc -l; builtin source ./e.sh`,
    `echo "$files" | wc -l; (eval "gh issue close 5191")`,
    `echo x | wc -l; (. ./f)`,
    `echo x | wc -l; x=$(source ./f)`,
    `echo "$(bash /tmp/x.sh)" | wc -l`,
    "echo \"`bash /tmp/x.sh`\" | wc -l",
    // Round 5: the exemption belongs to one statement, never to the line; every other statement is read as on main.
    `echo "$files" | wc -w; bash -c "@CLOSE@ $N"`,
    `echo "$files" | wc -w && bash -c "@CLOSE@ $N"`,
    `echo "$files" | wc -w || bash -c "@CLOSE@ $N"`,
    `echo x | wc -l; bash -c "$(printf 'g%s issue clo%s 5' h se)"`,
    `echo x | wc -l; echo y | bash`,
    `echo x | wc -l; printf 'g%s issue clo%s 5\\n' h se | bash`,
  ].map(c => c.replaceAll("@CLOSE@", CLOSE));
  test.each(REFUSED.map(c => [c]))("%s is refused or reads the close", command => {
    expect(parseCloseTarget(command, env, true).kind).not.toBe("none");
  });
});

/**
 * #5181: a substitution nested inside an assignment's substitution (`t=$(date -f x "$(date)" +%s)`, or inside an arithmetic
 * expansion) whose bodies are all plain read commands closes nothing, so the line reads `none`, whatever runs after it. A nested
 * substitution whose body is not idle, or that closes through one, stays refused.
 */
describe("#5181: a nested idle substitution in an assignment", () => {
  const NONE = [
    "t=$(( $(date -j -f '%Y' \"$(date -u +%Y)\" +%s) - 1 )); sleep 1",
    "t=$(date -j -f '%Y' \"$(date -u +%Y)\" +%s); bash /tmp/x/guest-read.sh",
    "t=$(date -j -u -f '%Y' \"$(date -u +%Y)\" +%s); sleep 1",
    "t=$(( $(date -u +%s) - 5 )); sleep 1",
    "t=$(date -u +%s); bash /tmp/x/guest-read.sh",
    "bash /tmp/x/guest-read.sh 2>&1 | head -30",
    "t=$(( $(date -j -u -f '%Y-%m-%dT%H:%M:%S' \"$(date -u +%Y-%m-%d)T$AT\" +%s) - $(date -u +%s) )); [ $t -gt 0 ] && sleep $t; bash /tmp/x/guest-read.sh 2>&1 | head -30",
  ];
  test.each(NONE.map(c => [c]))("%s reads none", command => {
    expect(parseCloseTarget(command, env, true).kind).toBe("none");
    expect(parseCloseTarget(command, env).kind).toBe("none");
  });

  const REFUSED = [
    `${CLOSE} "$(echo "$N")"`,
    `t=$(${CLOSE} "$(echo 1)" --repo a/b); sleep 1`,
    `t=$(date "$(${CLOSE} 5 -R a/b)"); bash /tmp/x/guest-read.sh`,
    `t=$(( $(${CLOSE} 5 -R a/b) - 1 )); sleep 1`,
    't=$(date "$($G issue $V 5)"); bash /tmp/x/guest-read.sh',
    'g=$(echo "$(bash -c "$X")"); sleep 1',
    't=$(date "$(sh /tmp/x/run.sh)"); sleep 1',
    // The arithmetic path: an idle substitution beside a non-idle one in the same expansion.
    "t=$(( $(date) + $(g''h issue c''lose 5 -R a/b) )); sleep 1",
    't=$(( $(date "$(date)") + $(bash -c "$X") )); sleep 1',
  ];
  test.each(REFUSED.map(c => [c]))("%s is refused", command => {
    expect(parseCloseTarget(command, env).kind).toBe("ambiguous");
  });
});

/**
 * #5182: a heredoc body fed to `cat` is text, whatever printf or echo words it holds, whether or not more commands follow.
 * A body written to a file another line names (a later `bash f`), a heredoc fed to a shell, and a body that expands a
 * substitution of its own stay refused.
 */
describe("#5182: a cat heredoc body that holds printf words", () => {
  const NONE = [
    "cat >> /tmp/x/x.md <<EOF\n\\$(printf pyt)hon3\nEOF\nbun /tmp/x/x.ts",
    "cat >> /tmp/x/x.md <<EOF\n\\$(printf pyt)hon3\nEOF",
    'cat >> /tmp/x/x.md <<EOF\nan eval "\\$(/usr/libexec/path_helper -s)" line\nEOF\nbun /tmp/x/x.ts',
    "cat >> /tmp/x/x.md <<EOF\nthe review found \\`printf pyt\\` spelled out\nEOF\nbun /tmp/x/x.ts",
    "cat >> /tmp/x/x.md <<EOF\nrun printf hello then echo hi\nEOF\nbun /tmp/x/x.ts",
    "cat <<EOF\n\\$(printf pyt)hon3\nEOF\nbun /tmp/x/x.ts",
  ];
  test.each(NONE.map(c => [c]))("%s reads none", command => {
    expect(parseCloseTarget(command, env, true).kind).toBe("none");
    expect(parseCloseTarget(command, env).kind).toBe("none");
  });

  const REFUSED = [
    `bash <<EOF\n${CLOSE} $(printf '%s' 12)\nEOF`,
    "bash <<EOF\n\\$(printf pyt)hon3\nEOF",
    "cat <<EOF | sh\n\\$(printf pyt)hon3\nEOF",
    // The file the body is written to is run by a later line.
    "cat >> /tmp/x/x.sh <<EOF\n\\$(printf pyt)hon3\nEOF\nbash /tmp/x/x.sh",
    // The file is run by a line that does not spell its name, or by a tool that reads it unnamed (review round 1).
    "cat > /tmp/d/run.sh <<EOF\n\\$(printf 'g%s is%s cl%s 5' h sue ose)\nEOF\nbash /tmp/d/r*",
    'cat > /tmp/d/run.sh <<EOF\n\\$(printf pyt)hon3\nEOF\nbash /tmp/d/ru""n.sh',
    "cat > /tmp/d/run.sh <<EOF\n\\$(printf pyt)hon3\nEOF\nf=ru; bash /tmp/d/${f}n.sh",
    "cat > /tmp/d/run.sh <<EOF\n\\$(printf pyt)hon3\nEOF\n. /tmp/d/r*",
    "cat > /tmp/d/run.sh <<EOF\n\\$(printf pyt)hon3\nEOF\ncat /tmp/d/r* | sh",
    "cat > /tmp/d/Makefile <<EOF\nall:\n\t\\$(printf pyt)hon3\nEOF\nmake -C /tmp/d",
    "cat > .git/hooks/post-commit <<EOF\n\\$(printf pyt)hon3\nEOF\nchmod +x .git/hooks/p*; git commit --allow-empty -m x",
    "cat > package.json <<EOF\n\\$(printf pyt)hon3\nEOF\nbun run build",
    "cat > /tmp/d/run.sh <<EOF\n\\$(printf pyt)hon3\nEOF\nbun .",
    // Round 2: the file is renamed by a glob, or loaded by an assignment or an extensionless path.
    "cat > /tmp/d/zz9 <<EOF\n\\$(printf pyt)hon3\nEOF\nmv /tmp/d/z* /tmp/d/r.sh\nbun /tmp/d/r.sh",
    "cat > /tmp/d/zz9 <<EOF\n\\$(printf pyt)hon3\nEOF\ncd /tmp/d && mv z* r.sh && bun r.sh",
    "cat > /tmp/d/run.js <<EOF\n\\$(printf pyt)hon3\nEOF\nNODE_OPTIONS=--require=/tmp/d/run node /tmp/y.js",
    "cat > /tmp/d/run.js <<EOF\n\\$(printf pyt)hon3\nEOF\nNODE_OPTIONS=--require=other.js node /tmp/y.js",
    // A plain `cat` inside a group, a substitution or a process substitution that a shell reads.
    "{\ncat <<EOF\n\\$(printf pyt)hon3\nEOF\n} | sh",
    "(\ncat <<EOF\n\\$(printf pyt)hon3\nEOF\n) | sh",
    "bash <(\ncat <<EOF\n\\$(printf pyt)hon3\nEOF\n)",
    'sh -c "$(\ncat <<EOF\n\\$(printf pyt)hon3\nEOF\n)"',
    "{\ncat > /dev/stdout <<EOF\n\\$(printf pyt)hon3\nEOF\n} | bash",
    // A target the guard cannot name is never read as a file no one runs.
    'cat >> "$F" <<EOF\n\\$(printf pyt)hon3\nEOF\nbash "$F"',
    // The heredoc expands a substitution of its own.
    `cat >> /tmp/x/x.md <<EOF\n$(printf pyt)hon3 ${CLOSE} 5 -R a/b\nEOF\nbun /tmp/x/x.ts`,
    `cat >> /tmp/x/x.md <<EOF\n$(${CLOSE} 5 -R a/b)\nEOF\nbun /tmp/x/x.ts`,
  ];
  test.each(REFUSED.map(c => [c]))("%s is refused", command => {
    expect(parseCloseTarget(command, env).kind).toBe("ambiguous");
  });
});
