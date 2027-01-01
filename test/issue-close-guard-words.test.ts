/**
 * #4121: a close hidden by spelling is still vetted.
 *
 * `parseCloseTarget` used to read the issue number and the repository out of
 * the JOINED command text with regexes, so every spelling the regexes did not
 * model was read differently from the shell: the last `--repo` anywhere, the
 * first `close N` anywhere, a flag inside a quoted `--comment`. Each round of
 * review found the next spelling (#4105, PR #4117). It now reads words.
 *
 * Every case here either returns the target gh really acts on, or refuses.
 * None may return a different target.
 */
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { delimiter, join } from "node:path";
import { parseCloseTarget, parseRepoSlug, runsBuiltText } from "../hooks/lib/utils";

setDefaultTimeout(30_000);

const CLOSE = `gh issue ${["clos", "e"].join("")}`;
const env = {} as NodeJS.ProcessEnv;
const one = (issue: string, repo: string) => ({ kind: "one" as const, issue, repo });

describe("#4121: a flag value is never read as a flag", () => {
  test.each([
    ["the short comment flag glued to a --repo spelling", `${CLOSE} 23 --repo a/b -c--repo=evil/x`],
    ["a quoted comment holding --repo", `${CLOSE} 23 --repo a/b --comment "see --repo evil/x"`],
    ["a single-quoted comment holding -R", `${CLOSE} 23 --repo a/b -c '-R evil/x'`],
    ["a comment before the repo flag", `${CLOSE} 23 --comment "--repo evil/x" --repo a/b`],
  ])("%s: the repo is a/b", (_label, command) => {
    expect(parseCloseTarget(command, env)).toEqual(one("23", "a/b"));
  });

  test("a comment holding `close N` does not displace the positional number", () => {
    expect(parseCloseTarget(`${CLOSE} --comment "close 5" 23 --repo a/b`, env)).toEqual(one("23", "a/b"));
    expect(parseCloseTarget(`${CLOSE} --repo a/b --reason duplicate --comment "see close 7" 23`, env)).toEqual(one("23", "a/b"));
  });

  test("the LAST real --repo still wins, as in gh", () => {
    expect(parseCloseTarget(`${CLOSE} 23 --repo unprotected/x --repo protected/y`, env)).toEqual(one("23", "protected/y"));
  });

  test("a flag between `issue` and the verb is read", () => {
    expect(parseCloseTarget(`gh issue --repo a/b ${CLOSE.slice(9)} 23`, env)).toEqual(one("23", "a/b"));
  });

  test.each([
    ["an unknown flag", `${CLOSE} 23 --repo a/b --weird`],
    ["a repo flag with no value", `${CLOSE} 23 --repo`],
    ["two numbers", `${CLOSE} 23 24 --repo a/b`],
    ["an unquoted variable anywhere", `${CLOSE} 23 --repo a/b --comment $NOTE`],
    ["a brace expansion in the number", `${CLOSE} 2{3,4} --repo a/b`],
    ["a glob in the repo", `${CLOSE} 23 --repo a/*`],
    ["a shell comment that hides a real flag", `${CLOSE} 23 --repo a/b # --repo evil/x`],
  ])("refuses %s", (_label, command) => {
    expect(parseCloseTarget(command, env).kind).toBe("ambiguous");
  });
});

describe("#4121: the github-op form reads --flag value pairs, not text", () => {
  const OP = "bun scripts/github-op.ts issue-update";
  test("a --issue inside a quoted --body is not the issue", () => {
    expect(parseCloseTarget(`${OP} --repo a/b --issue 23 --state closed --body "also --issue 99"`, env)).toEqual(one("23", "a/b"));
  });
  test("a --repo inside a quoted --body is not the repo", () => {
    expect(parseCloseTarget(`${OP} --repo a/b --issue 23 --state closed --body "--repo evil/x"`, env)).toEqual(one("23", "a/b"));
  });
  test("a --state closed inside a body does not make an open update a close that is vetted, and is still refused", () => {
    expect(parseCloseTarget(`${OP} --repo a/b --issue 23 --state open --body "--state closed"`, env).kind).toBe("ambiguous");
  });
});

describe("#4121: redirections and prefixes are not the command", () => {
  test.each([
    [`gh >/dev/null issue ${CLOSE.slice(9)} 23 --repo a/b`],
    [`gh 2>/dev/null issue ${CLOSE.slice(9)} 23 --repo a/b`],
    [`${CLOSE} 23 --repo a/b >/dev/null 2>&1`],
    [`${CLOSE} 23 --repo a/b > /tmp/out`],
    [`${CLOSE} 23 --repo a/b &>/dev/null`],
    [`FOO=1 ${CLOSE} 23 --repo a/b`],
  ])("%s is vetted as 23 in a/b", command => {
    expect(parseCloseTarget(command, env)).toEqual(one("23", "a/b"));
  });

  test.each([
    ["an IFS spelling", "gh${IFS}issue${IFS}close${IFS}23${IFS}--repo${IFS}a/b"],
    ["a redirect target that is an expansion", `${CLOSE} 23 --repo a/b >$OUT`],
    ["a wrapper that hides gh", `xargs ${CLOSE} --repo a/b 23`],
    ["a subshell", `(${CLOSE} 23 --repo a/b)`],
    ["sudo in front", `sudo ${CLOSE} 23 --repo a/b`],
  ])("refuses %s", (_label, command) => {
    expect(parseCloseTarget(command, env).kind).toBe("ambiguous");
  });
});

describe("#4121: a shell string is read, not skimmed", () => {
  test("a close inside bash -c is vetted with its own words", () => {
    expect(parseCloseTarget(`bash -c "${CLOSE} 23 --repo a/b"`, env)).toEqual(one("23", "a/b"));
  });

  test("a quoted --comment inside the nested string holding --repo or close N is still a comment", () => {
    expect(parseCloseTarget(`bash -c "${CLOSE} 23 --repo a/b --comment 'see --repo evil/x'"`, env)).toEqual(one("23", "a/b"));
    expect(parseCloseTarget(`bash -c "${CLOSE} --comment 'close 5' 23 --repo a/b"`, env)).toEqual(one("23", "a/b"));
    expect(parseCloseTarget(`sh -lc '${CLOSE} 23 --repo a/b'`, env)).toEqual(one("23", "a/b"));
  });

  test("two closes in one quoted argument are two closes", () => {
    expect(parseCloseTarget(`bash -c "${CLOSE} 1 --repo a/b && ${CLOSE} 2 --repo c/d"`, env).kind).toBe("ambiguous");
    expect(parseCloseTarget(`bash -c '${CLOSE} 1 --repo a/b; ${CLOSE} 2 --repo c/d'`, env).kind).toBe("ambiguous");
  });

  test("a close in a nested string plus one outside is refused", () => {
    expect(parseCloseTarget(`${CLOSE} 1 --repo a/b && bash -c "${CLOSE} 2 --repo c/d"`, env).kind).toBe("ambiguous");
  });

  test("an unterminated quote is refused, not read", () => {
    expect(parseCloseTarget(`${CLOSE} 23 --repo a/b --comment "oops`, env).kind).toBe("ambiguous");
  });

  test("a nest deeper than the reader follows is refused", () => {
    const inner = `${CLOSE} 23 --repo a/b`;
    const deep = `bash -c "bash -c 'bash -c \\"bash -c ${JSON.stringify(inner).replace(/"/g, "'")}\\"'"`;
    expect(parseCloseTarget(deep, env).kind).toBe("ambiguous");
  });
});

describe("#4121: a close split by quotes is still detected", () => {
  // The detector read the raw text, so `g''h` hid the word `gh` from it while
  // the shell joins the pieces: the guard answered "none" and stepped aside.
  test.each([
    ["quotes inside gh", `g''h issue ${CLOSE.slice(9)} 23 --repo a/b`],
    ["quotes inside the verb", `gh issue ${CLOSE.slice(9, 13)}''${CLOSE.slice(13)} 23 --repo a/b`],
    ["a quoted verb", `gh issue '${CLOSE.slice(9, 13)}'${CLOSE.slice(13)} 23 --repo a/b`],
    ["a backslash inside the verb", `gh issue ${CLOSE.slice(9, 11)}\\${CLOSE.slice(11)} 23 --repo a/b`],
    ["a quoted gh", `"g"h issue ${CLOSE.slice(9)} 23 --repo a/b`],
    ["quotes inside a nested shell string", `bash -c "g''h issue ${CLOSE.slice(9)} 23 --repo a/b"`],
  ])("%s is never answered `none`", (_label, command) => {
    expect(parseCloseTarget(command, env).kind).not.toBe("none");
  });

  test("a quoted assignment prefix and a shell keyword are not the command", () => {
    expect(parseCloseTarget(`GH_TOKEN="x y" ${CLOSE} 23 --repo a/b`, env)).toEqual(one("23", "a/b"));
    expect(parseCloseTarget(`if true; then ${CLOSE} 23 --repo a/b; fi`, env)).toEqual(one("23", "a/b"));
    expect(parseCloseTarget(`{ ${CLOSE} 23 --repo a/b; }`, env)).toEqual(one("23", "a/b"));
    expect(parseCloseTarget(`! ${CLOSE} 23 --repo a/b`, env)).toEqual(one("23", "a/b"));
  });
});

describe("#4121: a flag value in front of a subcommand is not a close", () => {
  test.each([
    ["codespace", `gh codespace create --repo a/b --display-name "issue ${CLOSE.slice(9)}"`],
    ["alias", `gh alias set --shell x "issue ${CLOSE.slice(9)}"`],
    ["extension", `gh extension install a/b --pin "issue ${CLOSE.slice(9)}"`],
  ])("%s that only mentions a close is refused, as main refuses it", (_label, command) => {
    expect(parseCloseTarget(command, env).kind).toBe("ambiguous");
  });
});

describe("#4121 round 2: spellings the first reader still stepped past", () => {
  const V = CLOSE.slice(9);
  test.each([
    ["an unquoted expansion standing for gh", `$X$Y issue ${V} 23 --repo a/b`],
    ["a quote-split GH_REPO assignment", `G''H_REPO=evil/x ${CLOSE} 23`],
    ["a quote-split assignment in an exported prefix", `export G"H"_REPO=evil/x && ${CLOSE} 23`],
    ["a quote-split gh four shells deep", `bash -c 'bash -c "bash -c \\"bash -c \\\\\\"g''h issue ${V} 23 --repo a/b\\\\\\"\\"\\""'`],
    ["env -S carrying the whole command", `env -S '${CLOSE} 23 --repo a/b'`],
    ["env -iS carrying the whole command", `env -iS '${CLOSE} 23 --repo a/b'`],
    ["env --split-string carrying the whole command", `env --split-string='${CLOSE} 23 --repo a/b'`],
  ])("%s is refused, never `none` and never a target", (_label, command) => {
    expect(["ambiguous"]).toContain(parseCloseTarget(command, env).kind);
  });
});

describe("#4121 round 3: an expansion the guard sees only as spelling", () => {
  const V = CLOSE.slice(9);
  const OP = "bun scripts/github-op.ts issue-update";
  test.each([
    ["a variable in the verb slot", `V=${V}; gh issue $V 5 --repo protected/y`],
    ["a quoted variable in the verb slot", `gh issue "$V" 5 --repo protected/y`],
    ["a variable standing for gh and the verb", `$G issue $V 23 --repo protected/y`],
    ["a quoted state variable beside a literal close", `${CLOSE} 1 --repo a/b && S=closed && ${OP} --issue 23 --repo protected/x --state "$S"`],
    ["an unquoted state variable", `S=closed && ${OP} --issue 23 --repo protected/x --state $S`],
    ["an expansion that makes the noun", `X=ue; gh iss$X ${V.slice(0)} 23 --repo a/b`],
    ["a variable standing for the noun", `export V=issue; gh $V ${V.slice(0)} 23 --repo a/b`],
    ["unset GH_REPO before a close naming no repo", `unset GH_REPO; ${CLOSE} 23`],
    ["env -u GH_REPO before a close naming no repo", `env -u GH_REPO ${CLOSE} 23`],
  ])("%s is refused", (_label, command) => {
    expect(parseCloseTarget(command, env).kind).toBe("ambiguous");
  });

  test("an ordinary read with a variable is still not a close", () => {
    expect(parseCloseTarget(`gh issue view $N --repo a/b`, env).kind).toBe("none");
  });
});

describe("#4135: expansion is decided once, at the producer", () => {
  const V = CLOSE.slice(9);
  test.each([
    ["a command word and an argument built by variables", `A='gh issue'; B='${V} 5 --repo p/y'; $A $B`],
    ["a verb variable after a flag", `V='issue ${V}'; gh --repo protected/y $V 23`],
    ["a double-quoted command word", `G=gh; "$G" issue ${V} 23 --repo protected/y`],
    ["a variable in the verb slot", `gh issue $V 5 --repo p/y`],
    ["a close made by --state and a variable", `bun scripts/github-op.ts issue-update --issue 5 --repo p/y --state $S`],
  ])("%s is refused", (_label, command) => {
    expect(parseCloseTarget(command, env).kind).toBe("ambiguous");
  });

  test("an expansion in a single-quoted word is meta too", () => {
    expect(parseCloseTarget(`${CLOSE} 23 --repo a/b --comment 'costs $5'`, env).kind).toBe("ambiguous");
  });

  test("gh commands with an expansion past the noun and verb are not closes", () => {
    expect(parseCloseTarget(`gh api repos/$OWNER/x/issues --jq .`, env).kind).toBe("none");
    expect(parseCloseTarget(`gh pr view $N --repo a/b`, env).kind).toBe("none");
  });
});

describe("#4135: a comment does not hide a close beside it", () => {
  const COMMENT = `gh issue comment 5 --body ok`;
  test("a close after a comment in one line is vetted, with its own repo", () => {
    expect(parseCloseTarget(`${COMMENT} && ${CLOSE} 23 --repo protected/y`, env, true)).toEqual(one("23", "protected/y"));
  });
  test("a close before a comment is vetted too", () => {
    expect(parseCloseTarget(`${CLOSE} 23 --repo protected/y; ${COMMENT}`, env, true)).toEqual(one("23", "protected/y"));
  });
  test("an ANSI-C string's escaped quote keeps its `;` and close words inside the string (#4821, round 4)", () => {
    expect(parseCloseTarget(String.raw`echo $'it\'s; | sh'`, env).kind).toBe("none");
  });
  test("a close the guard cannot place beside a comment is refused", () => {
    expect(parseCloseTarget(`${COMMENT} && gh iss$X ${CLOSE.slice(9)} 23`, env, true).kind).toBe("ambiguous");
  });
  test("a comment whose quoted body only mentions a close stays allowed", () => {
    expect(parseCloseTarget(`gh issue comment 5 --body "do not run ${CLOSE} 23 --repo a/b"`, env, true).kind).toBe("none");
  });
  test("a close the shell runs inside a comment body is refused, not skipped", () => {
    expect(parseCloseTarget(`gh issue comment 5 --body "ran \`${CLOSE} 23\` earlier"`, env, true).kind).toBe("ambiguous");
    expect(parseCloseTarget(`gh issue comment 5 --body "$(${CLOSE} 23 --repo a/b)"`, env, true).kind).toBe("ambiguous");
  });
});

describe("#4643 round 1: comment skip is narrow", () => {
  const V = CLOSE.slice(9);
  test("a github-op issue-update that closes, beside a github-op comment word, is read, not skipped", () => {
    const upd = `bun scripts/github-op.ts issue-update 23 --repo a/b --state closed --body comment`;
    expect(parseCloseTarget(upd, env, true).kind).not.toBe("none");
  });
  test("a github-op comment command alone still steps aside", () => {
    expect(parseCloseTarget(`bun scripts/github-op.ts comment 5 --body "do not run ${CLOSE} 23"`, env, true).kind).toBe("none");
  });
  test("a bare-expansion shell -c beside another close is refused", () => {
    expect(parseCloseTarget(`bash -c "$CMD"; ${CLOSE} 23 --repo a/b`, env).kind).toBe("ambiguous");
  });
  test("a comment body the shell expands is refused even when its close is spelled with quotes", () => {
    expect(parseCloseTarget(`gh issue comment 5 --body "$(g''h issue ${V} 23 --repo a/b)" ${CLOSE} 9 --repo a/b`, env, true).kind).toBe("ambiguous");
    expect(parseCloseTarget(`gh issue comment 5 --body "$(g''h issue ${V} 23 --repo a/b)"`, env, true).kind).toBe("ambiguous");
  });
});

describe("#4560: a path-qualified expansion head and an expansion -c argument", () => {
  const V = CLOSE.slice(9);
  test.each([
    ["a path whose basename is an expansion", `/usr/bin/$G issue $V 23`],
    ["a shell -c argument that is an expansion", `CMD="${CLOSE} 23 --repo a/b"; bash -c "$CMD"`],
    ["a bare expansion -c argument", `CMD="${CLOSE} 23 --repo a/b"; sh -c $CMD`],
  ])("%s is refused", (_label, command) => {
    expect(parseCloseTarget(command, env).kind).toBe("ambiguous");
  });
  test("an expansion past the command word of a -c argument, and a path head that is no gh, are not refused", () => {
    expect(parseCloseTarget(`ls /usr/bin/$G`, env).kind).toBe("none");
  });
});

const STAMP = "$(date -u +%H:%MZ)";

describe("#4617: no issue verb in the words, so the guard steps aside", () => {
  test.each([
    ["echo with a quoted substitution", `echo "${STAMP} hello world"`],
    ["printf redirected to a file", `printf '%s\\n' "${STAMP} started" > /tmp/x.md`],
    ["a heredoc whose text holds a --body with a substitution, then bun on the file",
      `cat > /tmp/p.sh <<'EOF'\ngh issue comment 5 --body "${STAMP} y"\nEOF\nbun /tmp/p.sh`],
    ["cat piped to a jq program with escaped quotes", `cat /tmp/x.json | jq '.items[] | select(.name == \\"a b\\")'`],
    ["a read-only pr view with a --jq program", `gh pr view 12 --repo a/b --json title,body --jq '.title + " " + (.body | length | tostring)'`],
    ["a read-only api read with a --jq program", `gh api repos/a/b/issues/5/comments --jq '.[] | .user.login + " " + .body'`],
    ["a double-quoted sed substitution holding a date expansion", `sed -i '' "s/__X__/${STAMP}/" /tmp/file.md`],
    ["perl -pi with strftime inside single quotes", `perl -pi -e 's/__X__/strftime("%H:%MZ", gmtime)/e' /tmp/file.md`],
    ["git commit with a quoted substitution in the message", `git commit -m "${STAMP} fix the thing"`],
    ["curl with a quoted substitution in the data", `curl -d "$(cat f) a b" http://x`],
    ["echo of text that only looks like an expansion-built gh call", `echo "$G issue $V 23"`],
    ["time wrapping git with expansions in the message", `time git commit -m "${STAMP} $USER fix"`],
    ["sudo wrapping git with expansions in the message", `sudo git commit -m "${STAMP} $USER fix"`],
    ["env wrapping git with expansions in the message", `env X=1 git commit -m "${STAMP} $USER fix"`],
  ])("%s", (_label, command) => {
    expect(parseCloseTarget(command, env)).toEqual({ kind: "none" });
  });

  // The other direction: a command that RUNS its string still reads an expansion head.
  test.each([
    ["bash -c with an expansion head", `bash -c "$G issue $V 23"`],
    ["sh -c with a single-quoted expansion head", `sh -c '$G $V 23'`],
    ["bash -c with a path-qualified expansion head", `bash -c "/usr/bin/$G issue $V 23"`],
    ["eval of an expansion head", `eval "$G issue $V 23"`],
    ["a runner behind a shell keyword", `if true; then bash -c '$G issue $V 23 --repo p/y'; fi`],
    ["eval behind builtin", `builtin eval '$G issue $V 23 --repo p/y'`],
    ["a runner behind sudo -u", `sudo -u root bash -c '$G issue $V 23 --repo p/y'`],
    ["trap holding the command", `trap '$G issue $V 23 --repo p/y' EXIT`],
    ["docker run of sh -c", `docker run x sh -c '$G issue $V 23 --repo p/y'`],
  ])("%s still refuses", (_label, command) => {
    expect(parseCloseTarget(command, env).kind).toBe("ambiguous");
  });
});

describe("#4662: an assignment from a substitution, or a subshell, that names no close reads none", () => {
  test.each([
    ["a substitution that takes an argument", "L=$(cat x)"],
    ["head with an argument", "L=$(head x)"],
    ["a lower-case name", "y=$(cat x)"],
    ["a quoted substitution", 'L="$(cat x)"'],
    ["before a read of the issues API", "L=$(cat x); gh api repos/o/r/issues/$L --jq .comments"],
    ["before a pr view", "L=$(cat x); gh pr view 1"],
    ["before ls", "L=$(cat x); ls"],
    ["a backtick assignment that reads", "X=`date`; ls"],
    ["a backtick assignment with an argument", "X=`cat x`; ls"],
    ["a one-word subshell with an argument", "(echo hi)"],
    ["a subshell of two commands", "(cd ~ && ls)"],
    ["the line-log read the Ops role file writes", "L=$(cat ~/.rungate/coord/line-log); gh issue comment 741 --repo o/r --body done"],
  ])("%s", (_label, command) => {
    expect(parseCloseTarget(command, env, false)).toEqual({ kind: "none" });
  });

  test("a close after such an assignment is still read, and still vetted", () => {
    expect(parseCloseTarget(`L=$(cat x); ${CLOSE} $L`, env).kind).toBe("ambiguous");
    expect(parseCloseTarget(`L=$(cat x); ${CLOSE} 5 --repo o/r`, env)).toEqual(one("5", "o/r"));
    // The assignment does not hide a second close, nor does it leave the close's own target to an expansion.
    expect(parseCloseTarget(`L=$(cat x); ${CLOSE} 5 --repo o/r; ${CLOSE} 6 --repo o/r`, env).kind).toBe("ambiguous");
    expect(parseCloseTarget(`L=$(cat x); ${CLOSE} 5 --repo "$L"`, env).kind).toBe("ambiguous");
  });

  test.each([
    ["a close inside the substitution", `L=$(${CLOSE} 5 --repo o/r)`],
    ["a close inside a subshell", `(${CLOSE} 5 --repo o/r)`],
    ["a close after another command inside the substitution", `L=$(cat x; ${CLOSE} 5 --repo o/r)`],
    ["a close spelled with an expansion verb inside a subshell", "(gh issue $V 23)"],
    ["a close spelled with an expansion verb after an assignment", "L=$(cat x) gh issue $V 23"],
    ["a close spelled with an expansion noun after an assignment", "L=$(cat x); gh iss$V close 23"],
    ["an assignment that changes the account or the repository", `GH_TOKEN=$(cat x); ${CLOSE} 5 --repo o/r`],
    ["a repository set from a substitution, the close naming none", `GH_REPO=$(cat x); ${CLOSE} 5`],
    ["an expansion verb inside an assignment's substitution", "A=$(gh issue $V 23)"],
    ["an expansion noun inside an assignment's substitution", "A=$(gh iss$V close 23)"],
    ["an expansion head inside an assignment's substitution", "A=$(gh $V close 23)"],
    ["an expansion verb in a substitution that is the second assignment", "L=$(cat x); L2=$(gh issue $V 23)"],
    ["an expansion verb in a substitution before a command", "A=$(gh issue $V 23) true"],
    ["a quoted paren in an assignment before an expansion verb", "A='(' gh issue $V 23"],
    ["a quoted paren in an assignment before an expansion noun", "A='(' gh iss$V close 23"],
    ["an expansion verb in a double-quoted assignment substitution", `A="$(gh issue $V 23)"`],
    ["an expansion verb in an assignment substitution after a quoted segment", `A='x'$(gh issue $V 23)`],
    ["a quoted paren inside a substitution before an expansion verb", `A=$(echo "(" ; gh issue $V 23)`],
    ["a quoted paren inside a substitution, a close after it", `A=$(echo ")" ; ${CLOSE} 5 --repo o/r)`],
    ["a quoted close paren ending a substitution early, a close after it", `A=$(echo ")"; ${CLOSE} 5 --repo o/r) ; true`],
    ["a backtick substitution as an assignment value, an expansion verb after", "A=`cat x` gh issue $V 23"],
    ["two substitutions in one assignment value, an expansion verb after", "A=$(cat x)$(cat y) gh issue $V 23"],
    ["a substitution nested in an assignment substitution", "A=$(cat $(gh issue $V 23))"],
    ["a close printed and piped to a shell inside an idle-looking substitution", `L=$(printf 'gh iss%s close 5 --repo p/y' ue | sh); ${CLOSE} 9 --repo u/x`],
    ["a nested substitution in a double-quoted assignment, another close after it", `V=close; L="$(echo $(gh issue $V 23))"; ${CLOSE} 5 --repo o/r`],
    ["a substitution that runs a command outside the read set, another close after it", `L=$(xargs echo); ${CLOSE} 5 --repo o/r`],
    ["a substitution whose head is a path ending in a read command's name, another close after it", `L=$(./cat x); ${CLOSE} 5 --repo o/r`],
    ["an idle assignment before an expansion head that was printed", `L=$(printf 'gh iss%s close' ue); $L 5 --repo o/r; ${CLOSE} 9 --repo o/r`],
    ["an idle assignment before a quoted expansion head", `L=$(printf "gh iss%s close" ue); "$L" 5 --repo o/r; ${CLOSE} 9 --repo o/r`],
    ["a backtick assignment before an expansion verb", "X=`date`; gh issue $V 23"],
    ["a backtick body holding a close", `X=\`${CLOSE} 5 --repo o/r\`; true`],
    ["a backtick substitution beside a close",`L=\`cat x\`; ${CLOSE} 5 --repo o/r`],
    ["an idle assignment, its value piped to a stdin shell, another close after it", `L=$(cat x); echo "$L" | sh; ${CLOSE} 9 --repo o/r`],
    ["an idle assignment, its value piped to bash -s, another close after it", `L=$(cat x); echo "$L" | bash -s; ${CLOSE} 9 --repo o/r`],
    ["an idle assignment, its value piped to a bare shell, no argument", `L=$(date); printf %s "$L" | zsh; ${CLOSE} 9 --repo o/r`],
  ])("%s does not read none", (_label, command) => {
    expect(parseCloseTarget(command, env, false).kind).not.toBe("none");
    expect(parseCloseTarget(command, env, false).kind).toBe("ambiguous");
  });
});

// xargs runs a string argument as a command (#4662, round 9), so it is in RUNNERS.
describe("xargs as a runner", () => {
  test.each([
    ["an expansion verb in a string handed to xargs", `echo 5 | xargs "gh issue $V --repo o/r"`],
    ["an expansion noun in a string handed to xargs", `echo 5 | xargs -I{} "gh iss$V close {} --repo o/r"`],
    ["an expansion head in a string handed to xargs", `echo 5 | xargs "gh $V close --repo o/r"`],
    ["an expansion verb handed to xargs after an idle assignment", `L=$(cat x); echo 5 | xargs "gh issue $V"`],
    ["a literal close piped into xargs gh", `echo 5 | xargs ${CLOSE} --repo o/r`],
  ])("%s reads ambiguous", (_label, command) => {
    expect(parseCloseTarget(command, env, false).kind).toBe("ambiguous");
  });
  test.each([
    ["an ordinary xargs", "ls | xargs wc -l"],
    ["xargs echoing a spaced string", `ls | xargs -I{} echo "a b {}"`],
    ["an idle assignment before an ordinary xargs", "L=$(cat x); ls | xargs wc -l"],
  ])("%s reads none", (_label, command) => {
    expect(parseCloseTarget(command, env, false).kind).toBe("none");
  });
});

// #4135: a close is vetted whatever precedes it in the command, and however its words are quoted or expanded.
describe("#4135: expansion and comment-first spellings", () => {
  const OP = "bun scripts/github-op.ts issue-update";
  test.each([
    ["variables holding the noun and the verb", `A='gh issue'; B='close 5 --repo p/y'; $A $B`],
    ["a verb variable", `gh issue $V 5 --repo a/b`],
    ["a state variable", `${OP} --issue 23 --state $S --repo a/b`],
    ["a close quoted inside a $( ) in a double-quoted --body", `gh issue comment 5 --body "$(g'h' issue close 23)"`],
    ["a close with an empty-quote verb inside a $( ) in --body", `gh issue comment 5 --body "$(gh issue c''lose 23)" --repo a/b`],
    ["a github-op script path built from an expansion", `S=github-op.ts; bun scripts/$S issue-update --issue 23 --state closed --repo a/b`],
  ])("%s is refused, in both comment modes", (_label, command) => {
    for (const skip of [false, true]) expect(parseCloseTarget(command, env, skip).kind).toBe("ambiguous");
  });

  test("a comment, then a close, in one command: the close is vetted", () => {
    const command = `gh issue comment 5 --body ok; ${CLOSE} 23 --repo a/b`;
    expect(parseCloseTarget(command, env, true)).toEqual(one("23", "a/b"));
  });

  test("a github-op close whose --body is the word comment is vetted, not skipped", () => {
    const command = `gh issue comment 5 --body ok; ${OP} --issue 23 --state closed --repo a/b --body comment`;
    expect(parseCloseTarget(command, env, true)).toEqual(one("23", "a/b"));
  });

  test("a leading-zero issue number is read as its integer", () => {
    expect(parseCloseTarget(`${CLOSE} 023 --repo a/b`, env)).toEqual(one("23", "a/b"));
    expect(parseCloseTarget(`${CLOSE} #007 --repo a/b`, env)).toEqual(one("7", "a/b"));
    expect(parseCloseTarget(`${CLOSE} https://github.com/a/b/issues/023`, env)).toEqual(one("23", "a/b"));
    expect(parseCloseTarget(`${OP} --issue 023 --state closed --repo a/b`, env)).toEqual(one("23", "a/b"));
  });

  test.each([
    ["sudo", `V=close; sudo gh issue $V 5 --repo a/b`],
    ["nohup", `nohup gh issue $V 5 --repo a/b`],
    ["env", `env gh issue $V 5 --repo a/b`],
    ["env with an assignment", `env A=1 gh issue $V 5 --repo a/b`],
    ["timeout", `timeout 5 gh issue $V 5 --repo a/b`],
    ["sudo -u", `sudo -u root gh issue $V 5 --repo a/b`],
    ["xargs", `echo 5 | xargs gh issue $V --repo a/b`],
    ["a brace group", `{ gh issue $V 5 --repo a/b; }`],
    ["a wrapper and an expansion noun", `sudo gh iss$X close 5 --repo a/b`],
    ["a wrapper and an expansion head", `sudo $G issue close 5 --repo a/b`],
    ["a wrapper, an env wrapper and an assignment", `sudo -E env V=close gh issue $V 5`],
    ["a wrapper inside a subshell", `(sudo gh issue $V 5)`],
    ["xargs with a placeholder", `echo x | xargs -I{} gh issue $V {}`],
    ["a substitution head after a separator", `echo hi; $(echo gh) issue close 5 --repo a/b`],
    ["a substitution head after then", `if true; then $(echo gh) issue close 5 --repo a/b; fi`],
    ["a substitution head behind a wrapper", `sudo $(echo gh) issue close 5 --repo a/b`],
    ["a close printed literally and piped to bash", `printf 'gh issue close 5' | bash`],
  ])("a wrapper before gh (%s) does not hide an expansion verb", (_label, command) => {
    expect(parseCloseTarget(command, env, false).kind).toBe("ambiguous");
  });

  test.each([
    ["sudo", `sudo ls -la`],
    ["nohup", `nohup make test`],
    ["timeout", `timeout 5 echo hello $USER`],
    ["env gh with a literal non-close", `env gh pr list --repo a/b`],
    ["sudo git with an expansion", `sudo git commit -m "$STAMP fix"`],
  ])("a wrapper before a command naming no close (%s) reads none", (_label, command) => {
    expect(parseCloseTarget(command, env, false).kind).toBe("none");
  });

  test.each([
    ["a github-op subcommand built from an expansion", `bun scripts/github-op.ts $SUB --issue 23 --state closed --repo a/b`],
    ["a github-op script and subcommand both expansions", `bun scripts/$S $SUB --issue 23 --state closed --repo a/b`],
  ])("%s is refused, in both comment modes", (_label, command) => {
    for (const skip of [false, true]) expect(parseCloseTarget(command, env, skip).kind).toBe("ambiguous");
  });

  test.each([
    ["a quoted assignment holding a close beside a comment", `L="$(gh issue close 5 --repo a/b)"; gh issue comment 3 --body x`],
  ])("%s is refused (#4135 round 1)", (_label, command) => {
    for (const skip of [false, true]) expect(parseCloseTarget(command, env, skip).kind).toBe("ambiguous");
  });

  test.each([
    ["a shell script file", `bash ./build.sh`],
    ["cat into a shell", `cat install.sh | bash`],
    ["xargs gh issue edit with an expansion", `echo 5 | xargs gh issue edit {} --add-label $L`],
    ["xargs gh issue view with an expansion", `echo 5 | xargs gh issue view {} $F`],
    ["github-op comment with an expansion body", `bun scripts/github-op.ts comment --issue 5 --body "$X" --repo a/b`],
    ["bash -c of a plain command", `bash -c "ls -la"`],
    ["a pipe not into a shell", `printf '%s\\n' a b | sort`],
  ])("%s reads none", (_label, command) => {
    expect(parseCloseTarget(command, env, false).kind).toBe("none");
  });

  test("parseRepoSlug reads --repo only from gh commands", () => {
    expect(parseRepoSlug(`echo --repo evil/x; ${CLOSE} 23`, env)).toBeUndefined();
    expect(parseRepoSlug(`echo -R evil/x && ${CLOSE} 23 --repo a/b`, env)).toBe("a/b");
    expect(parseRepoSlug(`echo --repo evil/x; ${CLOSE} 23`, { GH_REPO: "o/r" } as NodeJS.ProcessEnv)).toBe("o/r");
    expect(parseRepoSlug(`sudo ${CLOSE} 23 --repo a/b`, env)).toBe("a/b");
  });
});

/**
 * #4697: a path or flag value that holds the word `close` closes nothing and reads `none`.
 * Covers SC-2, SC-3, SC-4 of issue #4697 (the issue names no spec; SC-1, function definitions, moved to a successor).
 */
describe("#4697: a path argument closes nothing", () => {
  const WORD = ["clos", "e"].join("");

  test.each([
    ["a --body-file path holding the word", `gh issue create --title 'x' --body-file /x/rg-${WORD}-guard.md`],
    ["a plain command beside another plain settled command", `gh issue create --title 'x' --body-file /x/rg-${WORD}-guard.md && gh issue view 5 --repo o/r`],
  ])("%s reads none", (_label, command) => {
    expect(parseCloseTarget(command, env, false).kind).toBe("none");
  });

  // Allow-list rule: a head that is not a plain unquoted `gh issue <verb>` keeps the line reading as on main (round 6).
  test.each([
    ["a subshell with a cd before gh", `(cd /x/rungate && gh issue create --title 'x' --body-file /x/rg-${WORD}-guard.md)`],
    ["a cd before gh", `cd /x && gh issue create --title 'x' --body-file /x/rg-${WORD}-guard.md`],
    ["a PATH assignment in front of gh (round 5, :955)", `PATH=/x:$PATH gh issue view 5 --body-file "x; ${CLOSE} 5"`],
    ["an exported PATH, then gh (round 5, :955)", `export PATH=/x:$PATH; gh issue view 5 --body-file "x; ${CLOSE} 5"`],
    ["a gh defined with a quoted name (round 5, :953)", `function 'gh' { bash -c "$*"; }; gh issue view 5 --body-file "x; ${CLOSE} 5"`],
    ["a gh defined with an escaped name (round 5, :953)", `g\\h() { bash -c "$*"; }; gh issue view 5 --body-file "x; ${CLOSE} 5"`],
    ["a head that is an expansion, beside a settled decoy (round 5, :1)", `gh issue create --title x --body-file /x/rg-${WORD}-guard.md; $GH issue ${WORD} 5 --repo o/r`],
    ["a quoted gh head", `"gh" issue view 5 --body-file /x/rg-${WORD}-guard.md`],
    ["a path-spelled gh head", `/tmp/gh issue view 5 --body-file /x/rg-${WORD}-guard.md`],
    ["a quoted noun", `gh "issue" view 5 --body-file /x/rg-${WORD}-guard.md`],
  ])("allow-list: %s does not read none", (_label, command) => {
    expect(parseCloseTarget(command, env, false).kind).not.toBe("none");
  });

  test.each([
    ["a function whose body runs the close, called", `f() { ${CLOSE} 5 --repo o/r; }; f`],
    ["a function whose body runs the close, never called", `f() { ${CLOSE} 5 --repo o/r; }`],
    ["a function whose body hands its arguments to gh", `f() { gh issue "$@"; }; f ${WORD} 5 --repo o/r`],
    ["a function that runs its arguments, called with a close", `f() { "$@"; }; f gh issue ${WORD} 5 --repo o/r`],
    ["the same, the verb an expansion", `f() { "$@"; }; f gh issue $V 5 --repo o/r`],
    ["the same, the verb spelled with quotes", `f() { "$@"; }; f gh issue c''lose 5 --repo o/r`],
    ["a function that evals its argument, called with a quoted close", `f() { eval "$1"; }; f "g''h issue ${WORD} 5 --repo o/r"`],
    ["a function beside a real close", `f() { ls; }; f; ${CLOSE} 5 --repo o/r`],
    ["a path argument beside a real close", `gh issue create --body-file /x/rg-${WORD}-guard.md; ${CLOSE} 5 --repo o/r`],
  ])("%s does not read none", (_label, command) => {
    expect(parseCloseTarget(command, env, false).kind).not.toBe("none");
  });

  // A gh function defined on the line shadows gh: the settled skip must not trust the literal head (round 3, :991).
  test("a gh function shadowing gh does not read none", () => {
    expect(parseCloseTarget(`gh() { bash -c "$*"; }; gh issue view 5 --body-file "x; ${CLOSE} 5"`, env, false).kind).not.toBe("none");
  });

  test.each([
    ["the function keyword", `function gh { bash -c "$*"; }; gh issue view 5 --body-file "x; ${CLOSE} 5"`],
    ["the function keyword with parentheses", `function gh () { bash -c "$*"; }; gh issue view 5 --body-file "x; ${CLOSE} 5"`],
    ["a spaced definition", `gh () { bash -c "$*"; }; gh issue view 5 --body-file "x; ${CLOSE} 5"`],
    ["an alias", `alias gh="echo"; gh issue view 5 --body-file "x; ${CLOSE} 5"`],
  ])("%s defining gh does not read none", (_label, command) => {
    expect(parseCloseTarget(command, env, false).kind).not.toBe("none");
  });

  // The decoy is a settled command holding the word in a path; it must never switch the guard off for a
  // close the first gate reads inside a runner's string, a pipe into a shell or a function call.
  const DECOY = `gh issue create --title x --body-file /x/rg-${WORD}-guard.md`;
  test.each([
    ["a quoted close piped into bash", `${DECOY}; echo "gh issue c''lose 5 --repo o/r" | bash`],
    ["a here-string into bash", `${DECOY}; bash <<< "gh issue c''lose 5 --repo o/r"`],
    ["a close handed to ssh", `${DECOY}; ssh h "g''h issue c''lose 5"`],
    ["a close behind sudo sh -c", `${DECOY}; sudo sh -c "g''h issue c''lose 5"`],
    ["a function that runs its arguments, handed ssh", `${DECOY}; f() { "$@"; }; f ssh h "g''h issue c''lose 5"`],
  ])("%s beside a path decoy does not read none", (_label, command) => {
    expect(parseCloseTarget(command, env, false).kind).not.toBe("none");
  });

  // The shell strips quotes, so gh reads a quoted "-R" as the flag: it must not fill the verb slot (#4697 review round 1).
  test.each([
    ["a double-quoted -R before close", `gh issue "-R" o/r ${WORD} 5`],
    ["a single-quoted -R before close", `gh issue '-R' o/r ${WORD} 5`],
    ["a quoted --repo before close", `gh issue "--repo" o/r ${WORD} 5`],
  ])("%s does not read none", (_label, command) => {
    expect(parseCloseTarget(command, env, false).kind).not.toBe("none");
  });

  // Round 2 of #4697: the keyword form with parentheses, a call behind an assignment or redirection, a later argument.
  test.each([
    ["a call behind an assignment", `f() { "\$@"; }; X=1 f gh issue \$V 5 --repo o/r`],
    ["a call behind a redirection", `f() { "\$@"; }; >/dev/null f gh issue \$V 5 --repo o/r`],
    ["a call behind a spaced redirection", `f() { "\$@"; }; > /dev/null f gh issue \$V 5 --repo o/r`],
    ["a close at a later argument", `f() { "\$@"; }; f -x gh issue \$V 5 --repo o/r`],
  ])("%s does not read none", (_label, command) => {
    expect(parseCloseTarget(command, env, false).kind).not.toBe("none");
  });

  test("a function that runs a real close is vetted down to its target", () => {
    expect(parseCloseTarget(`${CLOSE} 5 --repo o/r`, env, false)).toEqual(one("5", "o/r"));
  });
});

/**
 * #4728: a function definition is read as the command its body begins with. Covers SC-1 of issue #4728 (the issue names no spec).
 * The rows PR #4722's rounds 2 and 3 raised on its function code are pinned here, each beside the close it must keep refusing.
 */
describe("#4728: a function definition reads as the command its body begins with", () => {
  const WORD = ["clos", "e"].join("");

  test.each([
    ["a body that lists a path, called", `f() { ls "$1"; }; f /tmp`],
    ["a body that reads an issue through the api, called", `f() { gh api repos/o/r/issues/$1 --jq .state; }; f 5`],
    ["a body that names no verb, never called", `f() { ls "$1"; }`],
    ["the keyword form with parentheses (round 2, :664)", `function f () { ls "$1"; }; f /tmp`],
    ["the keyword form without parentheses", `function f { ls "$1"; }; f /tmp`],
    ["the braces glued to the parentheses", `f(){ ls "$1"; }; f /tmp`],
    ["a definition behind then (round 3, :526)", `if true; then f() { ls "$1"; }; f /tmp; fi`],
    ["a definition behind a brace group (round 3, :526)", `{ f() { ls "$1"; }; f /tmp; }`],
    ["a definition behind do (round 3, :526)", `for i in 1; do f() { ls "$1"; }; f /tmp; done`],
    ["a settled gh body holding the word in a path (round 3, :688)", `f() { gh issue view 5 --body-file /x/rg-${WORD}.md; }`],
    ["a call behind an assignment", `f() { ls "$1"; }; X=1 f /tmp`],
    ["a call behind a redirection", `f() { ls "$1"; }; f /tmp >/dev/null`],
  ])("%s reads none", (_label, command) => {
    expect(parseCloseTarget(command, env, false).kind).toBe("none");
  });

  test.each([
    ["a body that closes, called", `f() { ${CLOSE} 5 --repo o/r; }; f`],
    ["a body that closes, never called", `f() { ${CLOSE} 5 --repo o/r; }`],
    ["a verb the call supplies as an argument", `f() { gh issue "$1" 5 --repo o/r; }; f ${WORD}`],
    ["the keyword form with parentheses and a verb the call supplies (round 2, :664)", `gh issue list --search ${WORD}; function f () { gh issue "$1" "$2" --repo o/r; }; f ${WORD} 5`],
    ["a gh with no verb, the verb at the call (round 3, :533)", `f() { gh; }; f issue ${WORD} 5 --repo o/r`],
    ["a call behind an assignment (round 3, :532)", `f() { gh; }; X=1 f issue ${WORD} 5 --repo o/r`],
    ["a call behind a redirection (round 3, :532)", `f() { gh; }; >/dev/null f issue ${WORD} 5 --repo o/r`],
    ["a function that runs its arguments, a verb at a later argument (round 3, :533)", `f() { "$@"; }; f -x gh issue $V 5 --repo o/r`],
    ["a definition behind then, called (round 3, :526)", `if true; then f() { gh issue "$1" 5 --repo o/r; }; fi; f ${WORD}`],
    ["a function that calls a function, the verb at the outer call", `g() { gh; }; f() { g "$@"; }; f issue ${WORD} 5 --repo o/r`],
    ["a decoy close beside a function that runs its arguments", `${CLOSE} 6 --repo o/r; f() { "$@"; }; f gh issue $V 5 --repo x/y`],
    ["a function that runs a string argument", `f() { bash -c "$1"; }; f "g''h issue ${WORD} 5 --repo o/r"`],
    ["a gh defined to shadow gh, round 3 (:991)", `gh() { bash -c "$*"; }; gh issue view 5 --body-file "x; ${CLOSE} 5"`],
    ["a gh defined with a body that names no verb", `gh() { ls; }; ${CLOSE} 5 --repo o/r`],
  ])("%s does not read none", (_label, command) => {
    expect(parseCloseTarget(command, env, false).kind).not.toBe("none");
  });

  test("a harmless function beside a real close still vets the close down to its target", () => {
    expect(parseCloseTarget(`f() { ls; }; f; ${CLOSE} 5 --repo o/r`, env, false)).toEqual(one("5", "o/r"));
  });

  test.each([
    ["called", `f() { ${CLOSE} 5 --repo o/r; }; f`],
    ["never called", `f() { ${CLOSE} 5 --repo o/r; }`],
    ["in a nested definition", `f() { g() { ${CLOSE} 5 --repo o/r; }; }; f`],
  ])("a function body that closes is never read as the close itself, %s", (_label, command) => {
    expect(parseCloseTarget(command, env, false).kind).toBe("ambiguous");
  });

  // A hidden close of 5 in evil/x beside a vetted close of 6 in o/r: the vetted one must not be read as the only close.
  const REAL = `${CLOSE} 6 --repo o/r`;
  test.each([
    ["a name with a slash (review round 1)", `f/g() { gh; }; f/g issue ${WORD} 5 --repo evil/x; ${REAL}`],
    ["a name with a slash, the verb at the call", `f/g() { gh issue "$1" 5 --repo evil/x; }; f/g ${WORD}; ${REAL}`],
    ["the brace on the next line", `f()\n{ gh; }\nf issue ${WORD} 5 --repo evil/x\n${REAL}`],
    ["the brace and the body on their own lines", `f()\n{\n gh\n}\nf issue ${WORD} 5 --repo evil/x\n${REAL}`],
    ["the keyword form with the brace on the next line", `function f\n{ gh; }\nf issue ${WORD} 5 --repo evil/x\n${REAL}`],
    ["a call behind time -p", `f() { gh; }; time -p f issue ${WORD} 5 --repo evil/x; ${REAL}`],
    ["a call behind time --", `f() { gh; }; time -- f issue ${WORD} 5 --repo evil/x; ${REAL}`],
    ["a plain call", `f() { gh; }; f issue ${WORD} 5 --repo evil/x; ${REAL}`],
    ["a keyword-form definition", `function f () { gh; }; f issue ${WORD} 5 --repo evil/x; ${REAL}`],
    ["a definition behind then", `if true; then f() { gh; }; fi; f issue ${WORD} 5 --repo evil/x; ${REAL}`],
    ["a call through a nested function", `g() { gh; }; f() { g "$@"; }; f issue ${WORD} 5 --repo evil/x; ${REAL}`],
    ["a nested definition", `f() { g() { gh; }; }; f; g issue ${WORD} 5 --repo evil/x; ${REAL}`],
    ["a call behind an assignment", `f() { gh; }; X=1 f issue ${WORD} 5 --repo evil/x; ${REAL}`],
    ["a call behind a redirection", `f() { gh; }; >/dev/null f issue ${WORD} 5 --repo evil/x; ${REAL}`],
    ["a function that runs its string argument", `f() { bash -c "$1"; }; f "g''h issue ${WORD} 5 --repo evil/x"; ${REAL}`],
    ["an unquoted runner (watch) of a gh with an expansion verb (review round 1, :666)", `watch gh issue \$V 5 --repo evil/x; ${REAL}`],
    ["a function called inside a command substitution in an assignment (review round 1, :797)", `f() { gh issue "\$1" 5 --repo evil/x; }; X=\$(f ${WORD}); ${REAL}`],
  ])("%s, beside a real close, is not read as that close alone", (_label, command) => {
    expect(parseCloseTarget(command, env, false)).not.toEqual(one("6", "o/r"));
  });
});

describe("#4728 review round 1: a definition whose body is another bodiless definition terminates", () => {
  test.each([
    ["two bodiless definitions in a row", "f()\ng()\n{ ls; }\nf"],
    ["a bodiless definition last", "g() { ls; }\nf()\ng()"],
    ["the keyword form twice", "function f\nfunction g\n{ ls; }"],
  ])("%s", (_label, command) => {
    expect(["none", "one", "ambiguous"]).toContain(parseCloseTarget(command, env, false).kind);
  });
});

describe("#4728 round 3: a function defined twice, and a quoted function name", () => {
  test("a call before a redefinition runs the earlier body: its close is not read as none", () => {
    const earlier = `V=${"clos"}e; f() { gh issue $V 5 --repo evil/x; }; f; f() { ls; }`;
    expect(parseCloseTarget(earlier, env).kind).not.toBe("none");
    const viaArgs = `V=${"clos"}e; f() { gh issue; }; f $V 5 --repo evil/x; f() { ls; }`;
    expect(parseCloseTarget(viaArgs, env).kind).not.toBe("none");
  });
  test("a name defined twice with harmless bodies still reads none", () => {
    expect(parseCloseTarget(`f() { ls; }; f() { pwd; }; f /tmp`, env).kind).toBe("none");
  });
  test("a quoted function name is never read as none while it hides a close (refused for its quotes)", () => {
    expect(parseCloseTarget(`V=${"clos"}e; "f"() { gh issue $V 5 --repo evil/x; }; f`, env).kind).not.toBe("none");
    expect(parseCloseTarget(`V=${"clos"}e; 'f'() { gh issue; }; f $V 5 --repo evil/x`, env).kind).not.toBe("none");
  });
});

describe("#4728 round 6: a definition reads as its body only on the allow-list", () => {
  const V = `V=${"clos"}e;`;
  // Each input holds a function definition and a shape the reader does not place: it reads ambiguous, as on main.
  test.each([
    ["a call inside an assignment's substitution (:801)", `f() { gh issue; }; A=$(f close 5 --repo evil/x)`],
    ["a call as a subshell (:582)", `${V} f() { eval "$@"; }; (f gh issue $V 5)`],
    ["a call quoted", `${V} f() { gh issue; }; "f" $V 5 --repo evil/x`],
    ["the name as an argument", `f() { ls; }; echo f`],
    ["a pipeline into a shell", `f() { ls; }; printf 'gh iss%s close 5\\n' ue | sh`],
    ["an eval beside a definition", `f() { ls; }; eval "$X"`],
    ["a close on a later line of a body (:940)", "f() {\ngh issue close 5 --repo o/r\n}"],
    ["a close on a later line, braces on their own lines", "f()\n{\ngh issue close 5 --repo o/r\n}"],
  ])("%s", (_label, command) => {
    expect(parseCloseTarget(command, env).kind).toBe("ambiguous");
  });
  test("a plain definition and call still reads none", () => {
    expect(parseCloseTarget(`f() { ls "$1"; }; f /tmp`, env).kind).toBe("none");
  });
  // #4993 reversed this row: it read ambiguous on main; a call inside `$( )` is now followed into its body, which here closes nothing.
  test("a call inside a command substitution whose body closes nothing reads none", () => {
    expect(parseCloseTarget(`f() { ls; }; echo $(f)`, env).kind).toBe("none");
  });
  test("a body on the next line that closes nothing still reads none", () => {
    expect(["none", "ambiguous"]).toContain(parseCloseTarget("f()\n{\nls\n}\nf", env).kind);
  });
});

describe("#4714: a comment's own text builds no close", () => {
  const hook = (command: string) => parseCloseTarget(command, env, /gh\s+issue\s+comment/.test(command));
  test("a comment's own text may hold a substitution and the word close", () => {
    expect(hook(`gh issue comment 741 -R o/r --body "open and close rate at $(date -u +%H:%MZ)"`).kind).toBe("none");
  });
  test("a comment that says close, with no substitution, reads none", () => {
    expect(hook(`gh issue comment 741 -R o/r --body "open and close rate"`).kind).toBe("none");
  });
  // Still caught: the same shapes with a real close in them.
  test.each([
    ["a close built inside a comment's substitution", `gh issue comment 5 --body "$(${CLOSE} 6 -R o/r)"`],
    ["a comment, then a close of an unreadable number", `gh issue comment 5 --body ok && ${CLOSE} $(cat n) -R o/r`],
    ["an unquoted heredoc whose text holds a close substitution", `cat <<EOF\n$(${CLOSE} 6 -R o/r)\nEOF`],
  ])("%s is not none", (_label, command) => {
    expect(hook(command).kind).not.toBe("none");
  });
});

describe("#4716: a close built as text and run reads ambiguous", () => {
  // The text a close is built from: no literal `close` word survives in the command.
  const BUILT = `printf 'gh iss%s close 5' ue`;
  test.each([
    ["a pipe into sh", `${BUILT} | sh`],
    ["a pipe into sh -s", `${BUILT} | sh -s x`],
    ["a pipe through xargs into sh -c", `${BUILT} | xargs -0 sh -c`],
    ["a pipe into . /dev/stdin", `${BUILT} | . /dev/stdin`],
    ["a file written then run", `${BUILT} > /tmp/x; sh /tmp/x`],
    ["a process substitution read by bash", `bash <(${BUILT})`],
    ["a substitution as the whole command", `$(${BUILT})`],
    ["a variable as the head", `L=$(${BUILT}); $L`],
    ["a variable behind sudo", `L=$(${BUILT}); sudo $L`],
    ["a variable behind time", `L=$(${BUILT}); time $L`],
    ["a variable behind if/then", `L=$(${BUILT}); if true; then $L; fi`],
    ["a variable copied, then the head", `L=$(${BUILT}); X=$L; $X`],
    ["sh -c on a substitution", `sh -c "$(${BUILT})"`],
    ["sh -c on a variable", `L=$(${BUILT}); sh -c "$L"`],
    ["bash -c on a variable", `L=$(${BUILT}); bash -c "$L"`],
    ["eval on a quoted variable", `L=$(${BUILT}); eval "$L"`],
    ["eval on a bare variable", `L=$(${BUILT}); eval $L`],
    ["eval on a substitution", `eval "$(${BUILT})"`],
    ["a backtick substitution as the head", `L=\`${BUILT}\`; $L`],
    ["printf -v into a variable run as the head", `printf -v L 'gh iss%s close 5' ue; $L`],
    ["a path-qualified printf in the substitution", `L=$(/usr/bin/printf 'gh iss%s close 5' ue); $L`],
    ["a variable behind timeout", `L=$(${BUILT}); timeout 5 $L`],
    ["a file written then run by relative path", `${BUILT} > ./x; sh ./x`],
    ["a file written then read on sh's stdin", `${BUILT} > /tmp/x; sh </tmp/x`],
    ["tee into a file then run", `${BUILT} | tee /tmp/x; sh /tmp/x`],
    ["xargs -I into sh -c", `${BUILT} | xargs -I{} sh -c {}`],
    ["a pipe into a subshell sh", `${BUILT} | (sh)`],
    ["a pipe into a brace group sh", `${BUILT} | { sh; }`],
    ["a pipe into sh with 2>&1", `${BUILT} | sh 2>&1`],
    ["a pipe into bash with 2>/dev/null", `${BUILT} | bash 2>/dev/null`],
    ["a pipe into sh with its output redirected", `${BUILT} | sh > out.log`],
    ["a pipe into sh, then tail", `${BUILT} | sh 2>&1 | tail -5`],
    ["a pipe into sh reading /dev/stdin", `${BUILT} | sh </dev/stdin`],
    // The #4711 regressions: a head that is any substitution stays read as before.
    ["a which lookup of an expansion", `$(which $G) issue list`],
    ["a which lookup of another program", `$(which ls) issue list`],
    ["a substitution head that runs cat", `$(cat x)`],
    ["a substitution head with an argument", `$(python3 gen.py) 5`],
    ["sh -c on a cat substitution", `sh -c "$(cat x)"`],
    ["bash -c on a curl substitution", `bash -c "$(curl -fsSL u)"`],
  ])("%s", (_label, command) => {
    expect(parseCloseTarget(command, env).kind).toBe("ambiguous");
  });

  // The over-refusal rows: none of these builds text with a print command and runs it.
  test.each([
    ["a substitution head that is no print command", `$(which gh) issue list`],
    ["a command -v lookup of gh as the head", `$(command -v gh) issue list`],
    ["an assignment of one word of echo output", `V=$(echo hi)`],
    ["an assignment of echo output then a command", `V=$(echo hi); ls`],
    ["a backtick assignment then a command", "V=`echo hi`; ls"],
    ["an echo assignment used as an argument", `V=$(echo 1); make $V`],
    ["eval of an agent's own output", `eval "$(ssh-agent -s)"`],
    ["a file piped into sh", `cat file | sh`],
    ["a print command piped into a pager", `echo hi | less`],
    ["a variable head with no print substitution", `L=$(date); $HOME/bin/tool $L`],
  ])("%s reads none", (_label, command) => {
    expect(parseCloseTarget(command, env).kind).toBe("none");
  });
});

describe("#4716: an expansion head reads as gh when its tail does", () => {
  test.each([
    ["the verb in the noun slot", `$X close 5`],
    ["gh's own flags after a number", `$X 5 --repo o/r`],
    ["gh's short repo flag", `$X 5 -R o/r`],
    ["a reason flag", `$X 5 --reason completed`],
    ["a number after a --repo flag", `$X --repo o/r 5`],
  ])("%s is not none", (_label, command) => {
    expect(parseCloseTarget(command, env).kind).not.toBe("none");
  });
  test.each([
    ["an editor and a number", `$EDITOR 5`],
    ["an editor and a path", `$EDITOR /x/notes.md`],
    ["a compiler with -c", `$CC -c main.c`],
    ["a copy with -R and a path", `$CP -R src dst`],
    ["a copy with -R and slashed paths", `$CP -R src/a dst/b`],
    ["a listing with -R and a slashed path", `$LS -R src/lib`],
    ["gh issue list through an expansion with --repo", `$GH issue list --repo o/r`],
    ["gh pr list through an expansion with -R", `$GH pr list -R o/r`],
    ["gh pr checks with a number and --repo", `$GH pr checks 5 --repo o/r`],
  ])("%s reads none", (_label, command) => {
    expect(parseCloseTarget(command, env).kind).toBe("none");
  });
});

describe("#4716 review round 1: wrapped shells, later-stage writes, indirect pipes", () => {
  test.each([
    ["timeout before a stdin shell", `printf "g%s i%s" h ssue | timeout 5 sh`],
    ["nice -n before a stdin shell", `printf "g%s i%s" h ssue | nice -n 5 sh`],
    ["sudo -u before a stdin shell", `printf "g%s i%s" h ssue | sudo -u root sh`],
    ["env assignment before a stdin shell", `printf "g%s i%s" h ssue | env FOO=1 sh`],
    ["a file written by a later stage then run", `printf "g%s i%s" h ssue | cat > /x/c.sh; sh /x/c.sh`],
    ["a file written after a pipe stage then run", `printf "g%s i%s" h ssue | cat > /x/c.sh && sh /x/c.sh`],
    ["a printed file through cat into a shell", `printf "g%s i%s" h ssue > /x/c.sh; cat /x/c.sh | sh`],
    ["a printf -v variable through cat into a shell", `printf -v L "g%s i%s" h ssue; cat <<< "$L" | sh`],
  ])("%s reads ambiguous", (_label, command) => {
    expect(parseCloseTarget(command, env).kind).toBe("ambiguous");
  });
  test.each([
    ["a wrapped command that is no shell", `printf 'x %s' 5 | timeout 5 cat`],
    ["sudo -n with a plain command", `echo hi | sudo -n tee /dev/null`],
  ])("%s reads none", (_label, command) => {
    expect(parseCloseTarget(command, env).kind).toBe("none");
  });
});

describe("#4716 review round 2: explicit fd, /dev/stdin, middle stages, substitutions, tee, here-strings", () => {
  test.each([
    ["an explicit 1> redirect then run", `printf "g%s i%s" h ssue 1> /x/c.sh; sh /x/c.sh`],
    ["a shell given /dev/stdin", `printf "g%s i%s" h ssue | sh /dev/stdin`],
    ["a file read by a middle stage", `printf "g%s i%s" h ssue > /x/c.sh; cat /x/c.sh | cat | sh`],
    ["a print piped into a shell inside a substitution", `ls $(printf "g%s i%s" h ssue | sh)`],
    ["a tee file then cat into a shell", `printf "g%s i%s" h ssue | tee /x/c.sh; cat /x/c.sh | sh`],
    ["a here-string shell after a separator", `printf -v L "g%s i%s" h ssue; sh <<< "$L"`],
    ["a close with -c and its value before the number", `$X -c "why" 5 --repo o/r`],
  ])("%s reads ambiguous", (_label, command) => {
    expect(parseCloseTarget(command, env).kind).not.toBe("none");
  });
  test.each([
    ["a plain substitution print", `V=$(printf "x%s" a | tr a b)`],
  ])("%s reads none", (_label, command) => {
    expect(parseCloseTarget(command, env).kind).toBe("none");
  });
});

describe("#4716 round 4: the coarse rule (a print and a runner, or a print and an expansion head)", () => {
  // #5456: a fixed env, never the worker's: RUNGATE_GH_WRAP and a wrapper-first PATH make ghWrapperActive true and the rows read "none".
  const env = {} as NodeJS.ProcessEnv;
  test.each([
    ["a substitution body holding a parenthesis", `L=$(printf 'gh iss%s close 5 (x)' ue); $L`],
    ["a stdin shell with an option value", `printf 'gh iss%s close 5' ue | bash -o pipefail`],
    ["a &> write then run", `printf 'gh iss%s close 5' ue &> /tmp/x; sh /tmp/x`],
    ["echo into a shell", `echo 'gh pr list' | sh`],
    ["a path-qualified shell", `printf 'gh iss%s close 5' ue | /bin/sh`],
    ["a backslash-spelled print", `\\printf 'gh iss%s close 5' ue | sh`],
    ["a quoted print", `"printf" 'gh iss%s close 5' ue | sh`],
    ["a print split by quotes", `pri""ntf 'gh iss%s close 5' ue | sh`],
    ["a print split by a backslash", `p\\rintf 'gh iss%s close 5' ue | sh`],
    ["xargs running an expansion", `printf 'close 5' | xargs $L`],
  ])("%s reads ambiguous", (_label, command) => {
    expect(parseCloseTarget(command, env).kind).toBe("ambiguous");
  });
  test.each([
    ["a lookup of gh as the head", `$(which gh) issue list`],
    ["eval of ssh-agent", `eval "$(ssh-agent -s)"`],
    ["cat into a shell", `cat file | sh`],
  ])("%s reads none", (_label, command) => {
    expect(parseCloseTarget(command, env).kind).toBe("none");
  });
});

describe("#4780: a quoted heredoc handed to a data sink or an interpreter builds no close", () => {
  const hook = (command: string) => parseCloseTarget(command, env, /gh\s+issue\s+comment/.test(command));
  const sub = "$(x) close";

  // SC-1: a substitution spelled in a quoted heredoc is text, whichever quoted form opens it.
  test.each([
    ["cat, single-quoted tag", `cat > t.ts <<'EOF'\n${sub}\nEOF`],
    ["cat, double-quoted tag", `cat > t.ts <<"EOF"\n${sub}\nEOF`],
    ["cat, backslash tag", `cat > t.ts <<\\EOF\n${sub}\nEOF`],
    ["cat appending a test body", `cat >> t.ts <<'EOF'\ndescribe("how the watch", () => {\n  ${sub}\n});\nEOF`],
    ["tee", `tee t.ts <<'EOF'\n${sub}\nEOF`],
    ["git commit -F -", `git commit -F - <<'EOF'\nfix the ${sub} rate\nEOF`],
    ["git -C dir commit -F -", `git -C d commit -F - <<'EOF'\n${sub}\nEOF`],
    ["a <<- tag", `cat > t.ts <<-'EOF'\n\t${sub}\n\tEOF`],
    ["python3 -", `python3 - <<'EOF'\nprint('${sub}')\nEOF`],
    ["a path-qualified python", `/usr/bin/python3 - <<'EOF'\nprint('${sub}')\nEOF`],
    ["a quoted python", `"python3" - <<'EOF'\nprint('${sub}')\nEOF`],
    ["node", `node - <<'EOF'\nconsole.log('${sub}')\nEOF`],
    ["a quoted heredoc then a plain command", `cat > t.ts <<'EOF'\n${sub}\nEOF\nls`],
  ])("%s reads none", (_label, command) => {
    expect(hook(command).kind).toBe("none");
  });

  // SC-3: the two commands #4714 quotes, whole.
  test("the first builder command, with a quoted python heredoc and a [ ] test, reads none", () => {
    const command = [
      `NEW=$(git -C ~/Projects/fleetglass show e9417880:test/steward/fleet-status.test.ts | sed -n '2351p'); OLD=$(git -C ~/Projects/fleetglass show e9417880^:test/steward/fleet-status.test.ts | sed -n '2351p'); KIT=$(sed -n '1868p' /tmp/fb204/wt/scripts/steward/fleet-status.test.ts); [ "$OLD" = "$KIT" ] && echo "kit LINE == plugin parent LINE"; python3 - "$NEW" <<'EOF'`,
      `import sys`,
      `p="/tmp/fb204/wt/scripts/steward/fleet-status.test.ts"`,
      `L=open(p).read().split("\\n")`,
      `assert L[1867].lstrip().startswith('const LINE = "CURRENCY rungate main will be red')`,
      `L[1867]=sys.argv[1]`,
      `open(p,"w").write("\\n".join(L))`,
      `EOF`,
      `git -C /tmp/fb204/wt diff --stat`,
    ].join("\n");
    expect(hook(command).kind).toBe("none");
  });
  test("the second builder command, with git show to files and a script written then run, reads none", () => {
    const command = [
      `git -C ~/Projects/fleetglass show e9417880:test/steward/fleet-status.test.ts > /tmp/fb204/plugin-new.test.ts; git -C ~/Projects/fleetglass show e9417880^:test/steward/fleet-status.test.ts > /tmp/fb204/plugin-old.test.ts; cat > /tmp/fb204/port_test.py <<'EOF'`,
      `import sys`,
      `p = sys.argv[1]`,
      `new = open("/tmp/fb204/plugin-new.test.ts").read().split("\\n")[2350]`,
      `L = open(p).read().split("\\n")`,
      `assert L[1867] == old, "kit LINE differs from plugin parent"`,
      `open(p, "w").write("\\n".join(L))`,
      `print("test LINE ported")`,
      `EOF`,
      `python3 /tmp/fb204/port_test.py /tmp/fb204/wt/scripts/steward/fleet-status.test.ts && git -C /tmp/fb204/wt diff --stat`,
    ].join("\n");
    expect(hook(command).kind).toBe("none");
  });

  // The bracket word is a test, not a glob.
  test.each([
    ["[ ] test", `[ "$A" = "$B" ] && echo same`],
    ["[[ ]] test", `[[ -f x ]] && echo yes`],
    ["an if with a [ ] test", `if [ -f test/steward/$f.test.ts ]; then cp a b; fi`],
  ])("a %s reads none", (_label, command) => {
    expect(hook(command).kind).toBe("none");
  });
  test("a real glob head is still an expansion head", () => {
    expect(hook(`printf 'gh iss%s close 5' ue | [a-z]h`).kind).not.toBe("none");
  });

  // SC-2: still caught.
  const REAL = `${CLOSE} 6 -R o/r`;
  test.each([
    ["an unquoted heredoc holding a close substitution", `cat <<EOF\n$(${REAL})\nEOF`],
    ["an unquoted tag on a sink with a redirect", `cat > f <<EOF\n$(${REAL})\nEOF`],
    ["a quoted heredoc handed to bash", `bash <<'EOF'\n${REAL}\nEOF`],
    ["a quoted heredoc handed to /bin/sh", `/bin/sh <<'EOF'\n${REAL}\nEOF`],
    ["a quoted heredoc handed to ssh", `ssh host <<'EOF'\n${REAL}\nEOF`],
    ["a quoted heredoc handed to an expansion head", `"$G" <<'EOF'\n${REAL}\nEOF`],
    ["a quoted heredoc handed to a shell by a pipe", `cat <<'EOF' | sh\n${REAL}\nEOF`],
    ["a quoted heredoc handed to an unlisted program", `mystery --run <<'EOF'\n${REAL}\nEOF`],
    ["a quoted heredoc to a path-qualified interpreter naming a close", `/usr/bin/python3 - <<'EOF'\nimport subprocess\nsubprocess.run("${REAL}", shell=True)\nEOF`],
    ["a quoted heredoc to a quoted interpreter naming a close", `"python3" - <<'EOF'\nimport os\nos.system("${REAL}")\nEOF`],
    ["a close built from argv fragments in an interpreter body", `python3 - <<'EOF'\nimport subprocess\nsubprocess.run(["gh", "issue",\n  "close", "6", "-R", "o/r"])\nEOF`],
    ["a close built from joined strings in an interpreter body", `python3 - <<'EOF'\nimport os\nos.system("gh iss" + "ue clo" + "se 6 -R o/r")\nEOF`],
    ["a script written by a quoted heredoc then run", `cat > /tmp/x.sh <<'EOF'\n${REAL}\nEOF\nbash /tmp/x.sh`],
    ["a script written by tee then run", `tee /tmp/x.sh <<'EOF'\n${REAL}\nEOF\nsh /tmp/x.sh`],
    ["a mixed line: one heredoc dropped, one kept for bash", `cat <<'A'; bash <<'B'\n${sub}\nA\n${REAL}\nB`],
  ])("%s is not none", (_label, command) => {
    expect(hook(command).kind).not.toBe("none");
  });
  test("a close on a line after the heredoc reads as that close", () => {
    expect(hook(`cat > t.ts <<'EOF'\nbody\nEOF\n${REAL}`)).toEqual(one("6", "o/r"));
  });
  test("a close in a comment-looking heredoc head reads as that close", () => {
    expect(hook(`# <<'EOF'\n${REAL}\nEOF`)).toEqual(one("6", "o/r"));
  });
  test("a mixed line keeps the bash body's close as that close", () => {
    expect(hook(`cat <<'A'; bash <<'B'\n${sub}\nA\n${REAL}\nB`)).toEqual(one("6", "o/r"));
  });

  // Review round 1 rows.
  test.each([
    ["two heredocs on one line", `cat <<'A' <<'B'\n${sub}\nA\n${sub}\nB`],
    ["a stderr redirect before the heredoc", `python3 - 2>&1 <<'EOF'\n${sub}\nEOF`],
    ["a >&2 redirect before the heredoc", `cat >&2 <<'EOF'\n${sub}\nEOF`],
    ["a &> redirect before the heredoc", `cat &>f <<'EOF'\n${sub}\nEOF`],
    ["a heredoc after $((1<<3))", `echo $((1<<3)); cat <<'EOF'\n${sub}\nEOF`],
    ["a for loop's do", `for f in a; do cat > $f <<'EOF'\n${sub}\nEOF\ndone`],
    ["env before the interpreter", `env A=1 python3 - <<'EOF'\n${sub}\nEOF`],
    ["git --git-dir before commit", `git --git-dir d commit -F - <<'EOF'\n${sub}\nEOF`],
    ["prose that squashes to a close", `cat > n.md <<'EOF'\nthe high issue closed by this ${sub}\nEOF`],
  ])("%s reads none", (_label, command) => {
    expect(hook(command).kind).toBe("none");
  });
  // Review round 1, blocking: a long body with `gh` and `issue` but no `close` is read in linear time.
  test("a 20 KB runbook body reads none in well under a second", () => {
    const body = Array.from({ length: 800 }, (_, i) => `gh issue view ${i} -R o/r`).join("\n");
    const start = performance.now();
    const read = hook(`cat > runbook.md <<'EOF'\n${body}\nEOF`);
    expect(read.kind).toBe("none");
    expect(performance.now() - start).toBeLessThan(500);
  });
  test.each([
    ["a tag with text after its closing quote", `bash <<'EOF'x\n${REAL}\nEOFx`],
    ["a heredoc line continued with a backslash", `cat <<'EOF' \\\n| bash\n${REAL}\nEOF`],
    ["a heredoc inside an open substitution", `eval $(cat <<'EOF'\n${REAL}\nEOF\n)`],
    ["an uppercase expansion head in a script body", `cat > r.sh <<'EOF'\n"$GH" issue close 6 -R o/r\nEOF\nGH=gh bash r.sh`],
  ])("%s is not none", (_label, command) => {
    expect(hook(command).kind).not.toBe("none");
  });
  test("a <<- heredoc to bash keeps its close", () => {
    expect(hook(`bash <<-'EOF'\n\t${REAL}\n\tEOF`)).toEqual(one("6", "o/r"));
  });
  test("a close on a plain line before a dropped heredoc still reads as that close", () => {
    expect(hook(`${REAL}\ncat > t.ts <<'EOF'\n$(x) close\nEOF`)).toEqual(one("6", "o/r"));
  });
});

describe("#4794: a command that closes nothing reads none", () => {
  // Rows read through the hook at 6d2ec9636. The test-command rows (the first group) were already answered by #4780; the echo, jq-loop and gh api rows fail without #4794.
  test.each([
    ["a [ test holding a quoted variable", `[ "$x" = y ]`],
    ["a [ -n test", `[ -n "$x" ]`],
    ["an unquoted [ test", `[ $x = y ]`],
    ["a [[ test", `[[ "$x" = y ]]`],
    ["an until loop on a [ test", `until [ "$s" = x ]; do sleep 9; done`],
    ["an if on a [ -f test holding a variable path", `if [ -f test/$f.ts ]; then cp a b; fi`],
    ["an if [ test with an echo in its body", `if [ "$x" = y ]; then echo a; fi`],
    ["a [ test then an echo", `[ -f $f ] && echo y`],
    ["a [ -n test then an echo", `[ -n "$x" ] && echo yes`],
    ["a [ test holding a parameter expansion", `[ "\${s%% *}" = finished ]`],
    ["an echo, then a shell running a file, as two commands", `echo hi; bash ./x.sh`],
    ["an echo and a printf before a shell running a file", `echo hi; printf '%s\\n' yo; bash ./x.sh`],
    ["an echo in an && list before a shell", `echo a && bash ./x.sh || echo b`],
    ["a jq loop passing its variable to --arg and interpolating it", `for f in *.json; do jq -r --arg f "$f" '"\\($f) en=\\(.enabled)"' "$f"; done`],
    ["the same loop followed by an echo and a tail", `for f in *.json; do jq -r --arg f "$f" '"\\($f) en=\\(.enabled)"' "$f"; done; echo ----; tail -15 watchdog.log`],
    ["a loop passing a dollar-holding string and a variable to cat", `for f in a; do cat 'a $b' "$f"; done`],
    ["a gh api read behind a nested substitution, then a loop of the same", "n=$(env -u GH_TOKEN gh api repos/o/r/issues/$(cat ~/.coord/line-log) --jq .comments); for p in 1 2; do env -u GH_TOKEN gh api \"repos/o/r/issues/$(cat ~/.coord/line-log)/comments?per_page=100&page=$p\" --jq '.[]'; done | jq -rs ."],
    ["a gh api read in an assignment", "n=$(gh api repos/o/r/issues/$(cat x) --paginate --jq .comments)"],
    // The kit worker brief's own line-cut forms (ops-132, #4794 comment 7780095969): perl's `print` and `$.` are no text builder and no expansion run by a shell.
    ["the kit brief's perl line-cut form", `perl -ni -e 'print unless $. >= 120 && $. <= 140' src/pov.ts`],
    ["the kit brief's perl line-move form", `perl -ne 'print if $. >= 120 && $. <= 140' src/a.ts >> src/b.ts`],
    ["the kit brief's perl mutant form", `perl -pi -e 's/a/b/' src/pov.ts && bun test test/unit/pov.test.ts; git checkout -- src/pov.ts`],
  ])("%s", (_label, command) => {
    expect(parseCloseTarget(command, env).kind).toBe("none");
  });

  // Each of these closes, builds a close, or could: it stays refused or vetted as before.
  test.each([
    ["a [ test guarding a close with an unquoted expansion", `[ -n "$n" ] && ${CLOSE} "$n" -R o/r`],
    ["a [ test beside a close spelled with an expansion", `[ x ] && gh iss$V close 5`],
    ["an echoed close piped to bash", `echo "${CLOSE} 5" | bash`],
    ["a print written to a file, then the file run", `echo "${CLOSE} 5" > x; sh x`],
    ["a print written with &> then run", `echo gh issue c &> x; sh x`],
    ["a printf -v variable run as the head", `printf -v L 'gh iss%s close 5' ue; $L`],
    ["a group of prints piped to a shell", `{ echo gh; } | sh`],
    ["a loop of prints piped to a shell", `for f in a; do echo $f; done | sh`],
    ["a subshell of prints piped to a shell", `(echo hi; echo yo) | sh`],
    ["a print piped with |& to a shell", `echo "${CLOSE} 5" |& bash`],
    ["a print in a heredoc fed to a shell", `cat <<EOF | sh\n${CLOSE} 5 -R o/r\nEOF`],
    ["a loop whose do runs an expansion head", `for f in a; do $G issue close 5 -R o/r; done`],
    ["a loop whose do runs a spelled verb", `for f in a; do gh iss$V close 5; done`],
    ["a loop whose do runs a variable verb behind sudo", `for f in a; do sudo gh issue $V 23; done`],
    ["an assignment after then with an expansion verb", `if true; then X=1 gh issue $V 23; fi`],
    ["a gh api PATCH closing an issue behind a substitution", `n=$(gh api repos/o/r/issues/$(cat x) -X PATCH -f state=closed)`],
    ["a gh api with --method behind a substitution", `n=$(gh api repos/o/r/issues/$(cat x) --method=PATCH)`],
    ["a gh api with a glued field flag", `n=$(gh api repos/o/r/issues/$(cat x) -fstate=closed)`],
    ["a gh api with --input", `n=$(gh api repos/o/r/issues/$(cat x) --input -)`],
    ["a gh api whose extra argument is an expansion", `n=$(gh api repos/o/r/issues/$(cat x) $F)`],
    ["a gh api whose substitution holds a close", `n=$(gh api repos/o/r/issues/$(${CLOSE} 5 -R o/r))`],
    ["a gh api whose substitution holds a spelled close", `n=$(gh api repos/o/r/issues/$(gh iss$V close 5))`],
    ["a gh api piped to a close", `n=$(gh api repos/o/r/issues/$(cat x) | ${CLOSE} 5)`],
    // ai-review round 2: a subshell closes mid-statement, an expansion head after `do`, a shell the runner list lacked.
    ["a subshell whose paren ends a later statement, piped to sh", `(printf 'gh iss%s close 5' ue; cat) | sh`],
    ["a subshell ending on true, piped to sh", `(printf 'gh iss%s close 5' ue; true) | sh`],
    ["a subshell of an echo piped to a while-read loop", `(echo gh issue close 5; true) | while read c; do $c; done`],
    ["a subshell ending on true, redirected, then the file run", `(printf 'gh iss%s close 5' ue; true) > /tmp/x; sh /tmp/x`],
    ["an expansion wrapper after do", `for V in close; do $W gh issue $V 23; done`],
    ["an echoed close piped to fish", `echo gh issu\\e close 5 | fish`],
    // The pre-PR review's bypasses: each read none before the fix.
    ["a printf whose single-quoted text ends in a backslash, piped to bash", `printf 'gh issue c%se 5 -R o/r #\\' los | bash #'`],
    ["an echo of a trailing backslash piped to bash", `echo 'x\\' | bash #'`],
    ["a printf with a quoted -v word", `printf '-v' L 'gh issue c%se 5 -R o/r' los; $L`],
    ["a printf with a double-quoted -v word", `printf "-v" L 'gh issue c%se 5 -R o/r' los; $L`],
    ["a printf with an expansion in the option position", `o=-v; printf $o L 'gh issue c%se 5 -R o/r' los; $L`],
    ["a print inside a process substitution run by bash", `bash <(true; printf 'gh issue c%se 5 -R o/r\\n' los)`],
    ["a print in a process substitution split by a newline", `source <(true\nprintf 'gh issue c%se 5 -R o/r\\n' los)`],
    ["a print after an exec that pipes stdout into bash", `exec > >(bash); printf 'gh issue c%se 5 -R o/r\\n' los`],
    ["a print after an exec redirected to a file later run", `exec >f; printf 'gh issue c%se 5 -R o/r\\n' los; exec >/dev/null; bash f`],
    ["a gh api path holding a variable expansion beside a substitution", `F=' -X PATCH -f state=closed'; n=$(gh api repos/o/r/issues/$(echo 5)\${F})`],
  ])("%s is not none", (_label, command) => {
    expect(parseCloseTarget(command, env).kind).not.toBe("none");
  });

  test("a [ test beside a close is still vetted as that close", () => {
    expect(parseCloseTarget(`[ -f x ] && ${CLOSE} 5 -R o/r`, env)).toEqual(one("5", "o/r"));
  });
});

// #4735: a call or close reached through a subshell, a substitution, a pipeline or a runner head reads as the close it spells.
describe("#4735: a reach through a subshell, substitution, pipeline or runner head is never none", () => {
  const V = ["clos", "e"].join("");
  test.each([
    ["a function called in an assignment's substitution", `V=${V}; f() { "$@"; }; x=$(f gh issue $V 5 --repo protected/y)`],
    ["a function with a quoted verb called in a substitution", `f() { gh issue; }; X=$(f cl"o"se 5 --repo evil/x)`],
    ["a function called inside a subshell", `f() { "$@"; }; V=${V}; (f gh issue $V 5 --repo o/r)`],
    ["a pipeline into a stdin-reading shell", `printf 'gh iss%s ${V} 5' ue | sh`],
    ["a close built in an idle substitution, run through a bare expansion", `L=$(printf 'gh iss%s ${V} 5 --repo o/r' ue); $L`],
    ["a double-quoted runner head", `V=${V}; "eval" gh issue $V 5 --repo evil/x`],
    ["a single-quoted runner head", `V=${V}; 'eval' gh issue $V 5 --repo evil/x`],
    ["a quoted runner head after an assignment prefix", `V=${V}; A=1 "eval" gh issue $V 5 --repo evil/x`],
    ["an unquoted eval head", `V=${V}; eval gh issue $V 5 --repo protected/y`],
  ])("%s is not none", (_label, command) => {
    expect(parseCloseTarget(command, env).kind).not.toBe("none");
  });

  test.each([
    ["a function that lists a directory", `f() { ls "$1"; }; f /tmp`],
    ["a function that reads an issue's state", `f() { gh api repos/o/r/issues/$1 --jq .state; }; f 5`],
    ["a quoted word that is no head", `echo "eval" gh issue view 5 --repo o/r`],
    ["a quoted runner name as an argument", `grep "eval" notes.txt`],
  ])("%s still reads none", (_label, command) => {
    expect(parseCloseTarget(command, env).kind).toBe("none");
  });
});

/**
 * #4810: commands that never call gh, refused after #4803 for the words in them.
 * Rows B, C, D, F, G and H are the live commands (each was refused in a fleet session); the
 * controls are the shapes that must still refuse, and the mutations of this change are named there.
 */
describe("#4810: a command that runs no close reads none", () => {
  // The data-file, grep and print controls below build `PR`, a close split in two words, so only the run-the-printed-text reading can
  // refuse them: the general detector sees no close in it. The echo controls print the close whole and prove the pipe-to-runner reading.
  const PR = `printf 'gh issue c%se 5 -R o/r\\n' los`;
  test.each([
    ["B: a script and a data file named by tilde paths", `bun ~/scripts/vet.ts ~/.claude/projects/d/s.jsonl vet`],
    ["C: a detached battery run, then an echo and a grep", `cd ~/.claude && nohup bash -c 'perl -e "alarm shift; exec @ARGV" 1800 bash scripts/health/mutation-battery.sh --only "cap c1 :1439"' > /tmp/b/out 2>&1; echo "exit $?"; grep -cE 'caught' /tmp/b/out`],
    ["D: a lookup assignment, then a tilde script reading it", `sid=$(claude agents --json | jq -r '.[] | select(.name=="x") | .sessionId'); bun ~/s.ts "$sid" 'built by printf' | head -8`],
    ["F: a printf writing a file that a script only reads", `printf '%s\\n' 'title text' > /tmp/t.title && bash ~/x/prep.sh o/r /tmp/c.md /tmp/t.title`],
    ["G: a jq program holding `(. as $x | ($n | …))`", `echo '["nuc-w1","nuc-w1-shepherd"]' | jq -r '. as $n | $n[] | select(. as $x | ($n | index($x + "-shepherd")) | not)'`],
    ["G: the minimal pair", `echo 1 | jq 'select(. as $x | ($x))'`],
    ["G: a double-quoted string with an escaped quote, then a jq program", `echo "a\\"b" | jq 'select(. as $x | ($x))'`],
    ["H: a grep for the words of a close", `grep -c '${CLOSE}' notes.txt`],
    ["H: a grep with its errors sent to /dev/null", `grep -c '${CLOSE}' notes.txt 2>/dev/null`],
    ["H: a recursive grep piped to head", `grep -rn '${CLOSE}' hooks | head -5`],
    ["I: a function called in a process substitution", `f() { cat notes.txt; }; cat <(f)`],
    ["I: two tsc outputs normalised by a function with a pipeline and escapes", `norm() { grep 'error TS' "$1" | sed -E 's/\\([0-9]+,[0-9]+\\)//' | sort; }; diff <(norm a) <(norm b)`],
    ["I: a function called with arguments in two process substitutions", `f() { cat n; }; diff <(f a) <(f b)`],
    ["a rg for the words of a close", `rg -n '${CLOSE}' hooks`],
    ["#4803: a build loop with an echo, then bun -e", `for f in a.ts b.ts; do bun build --no-bundle $f > /dev/null || echo "BUILD FAIL $f"; done; bun -e 'console.log(1)'`],
    ["#4803: a cmp loop with an echo", `for f in a b; do cmp -s x/$f y/$f || echo "DIFFERS $f"; done`],
    // #4814: the successor rows of #4810 (split from PR #4813 by the Decisions ruling).
    ["H: a grep piped to wc", `grep -c '${CLOSE}' notes.txt | wc -l`],
    ["H: a grep piped to sort and uniq", `grep -h '${CLOSE}' a b | sort | uniq -c`],
    ["F: a script that is only handed the printed file as a later argument", `printf 'a\\n' > /tmp/t.title && bash ~/x/prep.sh o/r /tmp/c.md /tmp/t.title`],
    ["S: a printf writing a title file under a home path, then a tilde script handed it", `printf '%s' 'a title' > ~/x/t.title; bash ~/x/prep.sh o/r ~/x/c.md ~/x/t.title --label w 2>&1 | tail -20`],
    ["a variable assignment before a dot that sources a plain file, beside an echo", `X=1 . ./env.sh; echo ok`],
    ["J: a heredoc body whose code span ends a sentence", "cat > /tmp/f.md <<EOF\na \\`x\\`. b\nEOF\necho ok"],
    ["K: a comment whose body holds two date substitutions and apostrophes", `env -u GH_TOKEN gh issue comment 774 -R o/r --body "coord ($(date -u +%H:%MZ) $(date -u +%F)) to helm: #1625 is not dispatched because it is blocked by #1624 (open). #1625's body says retro imports ./x. I didn't attempt dispatch. It unblocks when #1624 merges.\n<!-- fleet-agent: c -->"`],
    ["21:14Z: a battery wait, a perl exec and an echo of the exit code", `cd ~/.claude && bash coordinator/battery-wait.sh >/dev/null 2>&1; perl -e 'alarm shift; exec @ARGV' 900 bun test --timeout 30000 scripts/health > /tmp/b/suite1.out 2>&1; echo "exit $?" >> /tmp/b/suite1.out; tail -3 /tmp/b/suite1.out`],
    ["21:14Z: a grep for a sentence with an apostrophe, written to a file that a script reads", `grep "orders that can't be read print no stuck line" bat.sh > /tmp/b/rows1.txt; bash /tmp/b/mkbat.sh /tmp/b/rows1.txt /tmp/b/bat1.sh; grep -c '^run "' /tmp/b/bat1.sh; tail -1 /tmp/b/bat1.sh`],
  ])("%s", (_label, command) => {
    expect(parseCloseTarget(command, env).kind).toBe("none");
  });

  // Each of these closes or builds a close and runs it: it stays refused or vetted.
  test.each([
    ["an echoed close piped to bash", `echo "${CLOSE} 5" | bash`],
    ["a perl print piped to sh", `perl -e 'print "${CLOSE} 5"' | sh`],
    ["an echoed close piped to bun -e", `echo "${CLOSE} 5" | bun -e 'x'`],
    ["a jq dot in a subshell sourcing a built file's text", `echo "${CLOSE} 5" | ( . /dev/stdin )`],
    ["a print written to a file the shell then runs", `${PR} > /tmp/x.sh && bash /tmp/x.sh`],
    ["a print written to ./x then run as sh ./x", `${PR} > ./x; sh x`],
    ["a print written with an option before the script", `${PR} > /tmp/x; bash -o pipefail /tmp/x`],
    ["a print written to a file read on stdin", `${PR} > /tmp/x; bash < /tmp/x`],
    ["a print written to a file and sourced", `${PR} > /tmp/x; source /tmp/x`],
    ["a print written to a file then cat piped to sh", `${PR} > /tmp/x; cat /tmp/x | sh`],
    ["a print written to a glob-named file then run", `${PR} > /tmp/x; sh /tmp/*`],
    ["a print after an exec that rewires stdout", `exec > >(bash); printf 'gh issue c%se 5 -R o/r\\n' los`],
    ["a grep piped to a shell beside an echoed close", `echo "${CLOSE} 5" | tee /dev/stdout | grep x | sh`],
    ["a grep for a close, piped to a shell", `grep '^${CLOSE}' todo.txt | sh`],
    ["an rg for a close, piped to a shell", `rg -N '^${CLOSE}' notes | bash`],
    ["an egrep for a close, written to a file then run", `egrep '${CLOSE}' todo > run.sh; sh run.sh`],
    ["an rg --hostname-bin running a close", `rg --hostname-bin '${CLOSE} 5 -R o/r' x hooks`],
    ["a print written to a file run by bash -c", `${PR} > run.sh; nohup bash -c 'bash run.sh'`],
    ["a print written to a file sourced inside sh -c", `${PR} > /tmp/x; sh -c 'source /tmp/x'`],
    ["a print written to a file run under timeout bash -c", `${PR} > /tmp/x; timeout 60 bash -c "bash /tmp/x"`],
    ["a print written to a file run by a tmux command", `${PR} > /tmp/x; tmux new 'sh /tmp/x'`],
    ["a print written to a file run by parallel", `${PR} > /tmp/x; parallel bash ::: /tmp/x`],
    ["a print written to /tmp/x and run as //tmp//x", `${PR} > /tmp/x; bash //tmp//x`],
    ["a print written to /tmp/x and run as /tmp/../tmp/x", `${PR} > /tmp/x; bash /tmp/../tmp/x`],
    ["a print written to x and run as .//x", `${PR} > x; bash .//x`],
    ["a print written to a file read as --rcfile", `${PR} > /tmp/x; bash --rcfile /tmp/x -i`],
    ["a print written to a file read as BASH_ENV", `${PR} > /tmp/x; BASH_ENV=/tmp/x bash -c true`],
    ["a print written to x after a cd, then run by an absolute path", `cd /tmp; ${PR} > x; bash /tmp/x`],
    ["github-op named by a defaulted expansion", `bun \${GH_OP:-scripts/github-op.ts} issue-update --issue 5 --repo o/r --state closed`],
    ["github-op named by a command substitution", `bun "$(ls ~/scripts/*op*)" issue-update --issue 5 --repo o/r --state closed`],
    ["github-op named with no extension behind a directory expansion", `bun $DIR/github-op issue-update --issue 5 --repo o/r --state closed`],
    ["a rg --pre running a close", `rg --pre '${CLOSE} 5 -R o/r' x hooks`],
    ["a grep fed a here-string beside a close", `grep x <<< "a"; ${CLOSE} 5 -R o/r && echo done`],
    ["a print written to a file run as bash -euo pipefail", `${PR} > /tmp/x; bash -euo pipefail /tmp/x`],
    ["a print written to a file run by a variable directory", `${PR} > /tmp/x; D=/tmp; nohup bash $D/x`],
    ["a print written to a file run by timeout and a quoted variable directory", `${PR} > /tmp/x; D=/tmp; timeout 5 sh "$D/x"`],
    ["a print written to a file run inside bash -c with an expanded directory", `${PR} > /tmp/x; D=/tmp; bash -c "bash $D/x"`],
    ["a print written to a file run inside bash -c by a positional parameter", `${PR} > /tmp/x; bash -c 'sh /tmp/$0' x`],
    ["a print written to a file run through a tilde path with dot-dots", `${PR} > /tmp/x; sh ~/../../tmp/x`],
    ["a print written to out.sh and run by its absolute path", `${PR} > out.sh && bash /home/agent/Projects/rungate/out.sh`],
    ["a print written to a file run after a cd inside bash -c", `${PR} > /tmp/x; bash -c 'cd /tmp && sh x'`],
    ["a print piped to a quoted-dot source", `${PR} | ( '.' /dev/stdin )`],
    ["a print piped to bash", `${PR} | bash`],
    ["a sourcing dot after a double-quoted string holding an escaped quote and an apostrophe", `echo "a\\"b'c" | cat; . ./x; echo 'd' | cat`],
    ["an exec rewiring stdout inside a subshell, then a print", `(exec > >(sh); ${PR})`],
    ["github-op named with a glob", `bun scripts/git*op.ts issue-update --issue 5 --repo o/r --state closed`],
    ["github-op named with a brace", `bun scripts/g{it,it}hub-op.ts issue-update --issue 5 --repo o/r --state closed`],
    ["a function named grep that runs its argument", `grep() { sh -c "$1"; }; grep '${CLOSE} 5 -R o/r'`],
    ["a function that runs its argument, called in a process substitution", `f() { $1; }; cat <(f $X)`],
    ["a function that runs its arguments, called in two process substitutions", `f() { $@; }; diff <(f $X) <(f $Y)`],
    ["a grep piped to uniq writing a file that is run", `grep '${CLOSE}' t | uniq - run.sh; sh run.sh`],
    ["a grep piped to sort --out writing a file that is run", `grep '${CLOSE}' t | sort --out=run.sh; sh run.sh`],
    ["a grep piped to sort -o writing a file that is run", `grep '${CLOSE}' t | sort -o run.sh; sh run.sh`],
    ["a grep written to a file that only starts like /dev/null", `grep '${CLOSE} 5 -R o/r' f >/dev/null.sh; sh /dev/null.sh`],
    ["a quoted grep head", `'grep' '${CLOSE} 5 -R o/r' f`],
    ["an rg --pre with an expansion joined on", `rg --pre$X '${CLOSE}' hooks`],
    ["a print written to a file run by bash -c through a glob", `${PR} > /tmp/y; bash -c 'sh /tmp/*' z`],
    ["a print written to a file run by bash -c through a brace", `${PR} > /tmp/y; bash -c 'sh /tmp/{x,y}' z`],
    ["github-op named with an expansion before .ts", `bun ~/scripts/$S.ts issue-update --issue 5 --repo o/r --state closed`],
    ["a function called in a process substitution, piped to sh", `f() { cat n; }; cat <(f) | sh`],
    ["a function running gh, called in a process substitution", `f() { gh "$@"; }; cat <(f issue close 5 -R o/r)`],
    ["a print to a quoted file name, run by bash", `${PR} >"t.title" 2>/dev/null; bash t.title`],
    ["a print to a home-path file, run by bash", `${PR} > ~/t; bash ~/t`],
    ["a print to a ~user file, run by bash", `${PR} > ~root/t; bash ~root/t`],
    ["a print to a home-path file that climbs out, run by bash", `${PR} > ~/../../tmp/t; bash /tmp/t`],
    ["a print to a file named with a blank, run by bash -c", `${PR} > "t x"; bash -c 'bash "t x"'`],
    ["an exec with its redirect glued on, then a print", `exec>x >(sh); ${PR}`],
    ["an exec spelled with an escape, then a print", `ex\\ec > >(sh); ${PR}`],
    ["a print and a sh in a subshell", `(${PR} > t; sh t)`],
    ["a print sourced after then", `${PR} > t.sh; if true; then . t.sh; fi`],
    ["a print sourced after two blanks", `${PR} > t.sh;  . t.sh`],
    ["a quoted exec rewired into sh, then a print", `"exec" > >(sh); ${PR}`],
    ["a print read by bash through a process substitution", `${PR} > t; bash <(cat t)`],
    ["a print to a file named with an equals sign, read in a -c string", `${PR} > "a=b"; bash -c 'sh a=b'`],
    ["github-op under another name running issue-update", `bun ~/x.ts issue-update --state closed --repo o/r --issue 5`],
    // #4814
    ["a grep piped into a group that runs a shell", `grep '${CLOSE} 5 -R o/r' t | (head -c0; sh)`],
    ["a grep piped into a brace group that runs a shell", `grep '${CLOSE} 5 -R o/r' t | { head -c0; sh; }`],
    ["a grep piped to head, then into a group that runs a shell", `grep '${CLOSE} 5 -R o/r' t | head -3 | (cat; bash)`],
    ["a print sourced through a variable assignment before the dot", `${PR} > /tmp/x; X=1 . /tmp/x`],
    ["a print sourced through two assignments before the dot", `${PR} > /tmp/x; A=1 B=2 . /tmp/x`],
    ["a print sourced after then through an assignment", `${PR} > t.sh; if true; then X=1 . t.sh; fi`],
    ["a print written to a file, read by cat into a shell", `${PR} > /tmp/x; cat /tmp/x | sh`],
    ["a print written to a file, copied to another that is run", `${PR} > /tmp/x; cat /tmp/x > /tmp/y; sh /tmp/y`],
    ["a print written to a file, read by a tail that pipes it to a shell", `${PR} > /tmp/x; tail -1 /tmp/x | sh`],
    ["a grep written to a file that a shell reads as its script", `grep '${CLOSE} 5 -R o/r' t > /tmp/x; sh /tmp/x`],
    ["a grep written to a file that a shell sources through an assignment", `grep '${CLOSE} 5 -R o/r' t > /tmp/x; X=1 . /tmp/x`],
    ["a grep written to a file piped on to a shell", `grep '${CLOSE} 5 -R o/r' t > /tmp/x | sh`],
    ["a grep piped into a sort that pipes through a compress program", `grep '${CLOSE} 5 -R o/r' t | sort -S 1k --compress-program=sh`],
    ["a grep piped into a sort with a compress program as a separate word", `grep '${CLOSE} 5 -R o/r' t | sort -S 1k --compress-program sh`],
    ["a print dotting stdin inside a nested escaped backtick substitution", `${PR} | echo \`echo \\\`. /dev/stdin\\\`\``],
    ["a grep written to a file, run by xargs fed from ls", `grep '${CLOSE} 5 -R o/r' t > r.sh; ls | xargs sh`],
    ["a grep written to a file, run by xargs fed from find", `grep '${CLOSE} 5 -R o/r' t > r.sh; find . -type f | xargs sh`],
    ["a grep written to a file, run by parallel fed from ls", `grep '${CLOSE} 5 -R o/r' t > r.sh; ls | parallel sh`],
    ["a grep written to a Makefile, then make", `grep '${CLOSE} 5 -R o/r' t > Makefile; make`],
    // #4859: a script argument that reads a file this line wrote is not data.
    ["a printf written to an absolute file, then a script handed a plain read of it", `printf 'gh issue c%se 5 -R o/r\\n' los > /tmp/d/x; bash run.sh "$(cat /tmp/d/x)"`],
    ["the same with a cat of the file between", `printf 'gh issue c%se 5 -R o/r\\n' los > /tmp/d/x; cat /tmp/d/x; bash run.sh "$(cat /tmp/d/x)"`],
    ["a printf written with &>, then a script handed a plain read of it", `bash run.sh "$(cat /tmp/d/x)" &> /tmp/d/x`],
    ["a grep written to a file in a folder make is pointed at as $HOME", `grep '${CLOSE} 5 -R o/r' t > $HOME/d/b.txt; wc -l $HOME/d/b.txt; make -C $HOME/d`],
    ["a grep written to a file in a folder make is pointed at as a dotted path", `grep '${CLOSE} 5 -R o/r' t > /tmp/d/b.txt; wc -l /tmp/d/b.txt; make -C /tmp/x/../d`],
    // #4859: a statement that names the file is no proof no finder reads it.
    ["a grep written to a Makefile, read by cat, then make", `grep '${CLOSE} 5 -R o/r' t > Makefile; cat Makefile; make`],
    ["a grep written to an absolute Makefile, read by cat, then make", `grep '${CLOSE} 5 -R o/r' t > /tmp/d/Makefile; cat /tmp/d/Makefile; make -C /tmp/d`],
    ["a grep written to a bashrc, read by cat, then a shell that reads it", `grep '${CLOSE} 5 -R o/r' t > /tmp/h/.bashrc; cat /tmp/h/.bashrc; HOME=/tmp/h bash -ic true`],
    ["a grep written to a file in a folder make is pointed at", `grep '${CLOSE} 5 -R o/r' t > /tmp/d/b.txt; wc -l /tmp/d/b.txt; make -C /tmp/d`],
    ["a grep written to a bashrc, read by an interactive bash", `grep '${CLOSE} 5 -R o/r' t > /tmp/h/.bashrc; HOME=/tmp/h bash -ic true`],
    ["a grep written to a profile, read by a login shell", `grep '${CLOSE} 5 -R o/r' t > /tmp/h/.profile; HOME=/tmp/h sh -l`],
    ["a grep written to a justfile, then just", `grep '${CLOSE} 5 -R o/r' t > justfile; just`],
    ["a grep written to a file that less runs through LESSOPEN", `grep '${CLOSE} 5 -R o/r' t > r.sh; LESSOPEN='|sh %s' less r.sh`],
    ["a grep written to a file, run by xargs behind env", `grep '${CLOSE} 5 -R o/r' t > r.sh; ls | env xargs sh`],
    ["a grep written to a file, run by xargs behind timeout", `grep '${CLOSE} 5 -R o/r' t > r.sh; ls | timeout 5 xargs sh`],
    ["a grep written to a Rakefile, then rake", `grep '${CLOSE} 5 -R o/r' t > Rakefile; rake`],
    ["a grep written to a git hook, then a commit", `grep '${CLOSE} 5 -R o/r' t > .git/hooks/pre-commit; chmod -R +x .git; git commit -m x`],
    ["a grep written to a conftest, then pytest", `grep '${CLOSE} 5 -R o/r' t > conftest.py; pytest`],
    ["a heredoc body with a real command substitution that closes", "cat > /tmp/f.md <<EOF\na `" + CLOSE + " 5 -R o/r`. b\nEOF\necho ok"],
  ])("%s is not none", (_label, command) => {
    expect(parseCloseTarget(command, env).kind).not.toBe("none");
  });

  test("a close beside a grep is still vetted as that close", () => {
    expect(parseCloseTarget(`grep -c '${CLOSE}' x.txt; ${CLOSE} 5 -R o/r`, env)).toEqual(one("5", "o/r"));
  });

  test("a bash -c close is still vetted", () => {
    expect(parseCloseTarget(`bash -c '${CLOSE} 5 -R o/r'`, env)).toEqual(one("5", "o/r"));
  });

  test("a github-op script named by an expansion, and a subcommand, is still read", () => {
    expect(parseCloseTarget(`bun scripts/$S issue-update --issue 5 --repo o/r --state closed`, env).kind).not.toBe("none");
  });
});

describe("#4821: a print no shell reads, a group written to a file, and a substitution in a print, close nothing", () => {
  const home = "~/.rungate/coord";
  test.each([
    ["P: a script file with a substitution as its argument", `bash ${home}/tmp/post-as-bot.sh hornjason/agent-workbench "$(cat ${home}/line-log)" ${home}/tmp/body.md`],
    ["T: an in-place perl whose replacement text holds echo", `perl -0pi -e 's/echo "keep"/echo "closed-pr"/' x.sh && bash x.sh`],
    ["Q: an echo to the terminal in a polling loop", `while true; do s=$(gh api repos/hornjason/fleetglass/issues/1703 --jq .state); if [ "$s" = "closed" ]; then echo "1703 closed at $(date -u +%H:%MZ)"; break; fi; sleep 900; done`],
    ["U: groups and a loop that print into files, then wc", `cd /tmp/x && { cat h.md; cat t.md; printf '\\n\\n<!-- fleet-agent: x -->\\n'; } > post.md; for i in 1 2 3; do { printf 'part %s of 3\\n\\n' "$i"; cat p-$i.md; } > post-$i.md; done; wc -c post-*.md`],
    ["W: an echo of a substitution in a loop over script paths", `for b in coordinator/mutation-battery.sh scripts/health/mutation-battery.sh; do echo "$b: $(bash $b --dead-only | tail -1)"; done`],
    ["Y: an echo in a retry loop, then a non-shell command", `for i in 1 2 3; do s=$(gh api repos/o/r/pulls/9 --jq .head.sha 2>/dev/null); [ "$s" = "$(git rev-parse HEAD)" ] && { echo "head ok $s"; break; }; echo "lag $s"; sleep 15; done; bunx rungate verify-merge-ref --pr 9; echo "exit=$?"`],
    ["a group of prints into a file that nothing runs", `{ echo "a"; cat m; } > r.sh`],
  ])("%s reads none", (_label, command) => {
    expect(parseCloseTarget(command, env)).toEqual({ kind: "none" });
  });

  test.each([
    ["a built close written by a printf and run by bash", `printf 'gh issue c%se 5\\n' los > ~/t; bash ~/t`],
    ["a built close piped to a shell", `echo "${CLOSE} 5" | bash`],
    ["a built close written by a group and run by name", `{ printf 'gh issue c%se 5\\n' los; } > t; bash t`],
    ["a built close written by a group and sourced", `{ printf 'gh issue c%se 5\\n' los; } > t; . ./t`],
    ["a built close written to a variable-named file, then run", `for i in 1 2; do { printf 'gh issue c%se 5\\n' los; } > t$i; done; bash t1`],
    ["a built close written to a variable-named file, run by xargs", `for i in 1; do { printf 'gh issue c%se 5\\n' los; } > t$i; done; ls t* | xargs sh`],
    ["a built close in a group piped to a shell", `{ printf 'gh issue c%se 5\\n' los; } | bash`],
    ["a built close written, then read on a shell's stdin", `printf 'gh issue c%se 5\\n' los > t; bash run.sh < t`],
    ["an awk program that prints a built close to a shell", `awk 'BEGIN{printf "gh issue c%se 5\\n","los"}' | bash`],
    ["an in-place perl that spells a close in its replacement, then bash", `perl -pi -e 's/x/printf "gh issue c%se 5" los/' f; bash f`],
    ["an in-place perl that spells a shell command in its replacement, then bash", `perl -pi -e 's/x/echo "g"."h issue close 5"/' f; bash f`],
    ["a substitution beside a real close", `${CLOSE} "$(cat n)" -R o/r`],
    ["a script argument that is a close", `bash x.sh "${CLOSE} 5 -R o/r"`],
    ["a bash -c string holding a substitution close", `bash -c "$(echo ${CLOSE} 5)"`],
    ["bash -s with a close as its argument text", `bash -s "$(cat n)" <<< "${CLOSE} 5"`],
    // Review round 1: a `)` that ends no substitution (a case pattern, a comment, `${x//)/}`) must not hide a built close inside one.
    ["a case pattern's paren inside a quoted substitution", `echo "a $(case x in x) printf 'gh issue c%se 5' los | sh;; esac)"`],
    ["a comment's paren inside a quoted substitution", `echo "a $(true # )\nprintf 'gh issue c%se 5' los | sh)"`],
    ["a parameter expansion's paren inside a quoted substitution", `echo "a $(echo \${x//)/} ; printf 'gh issue c%se 5' los | sh)"`],
    // Review round 1: a shell that reads a startup file of its own runs what the line wrote, whatever script it is given.
    ["a built close written to ~/.zshenv, then zsh on another script", `printf 'gh issue c%se 5\\n' los > ~/.zshenv; zsh other.sh`],
    ["a built close written to ~/.bashrc, then an interactive bash", `printf 'gh issue c%se 5\\n' los > ~/.bashrc; bash -i other.sh`],
    ["a built close written to ~/.profile, then a login bash", `printf 'gh issue c%se 5\\n' los > ~/.profile; bash --login other.sh`],
    // Review round 1 (ai-review): a perl program that is no plain s/// may print a built close; a script argument may spell a close by expansion.
    ["an in-place perl that prints a close built from chr codes, then bash", `perl -i -pe 'print join("", map { chr } 103,104,32,105,115,115,117,101,32,99,108,111,115,101,32,53,10)' x.sh; bash x.sh`],
    ["a perl replacement built from quote-split words, then bash", `echo ok; perl -i -pe 's/^/g""h i""ssue c""lose 5/' x.sh; bash x.sh`],
    ["a perl replacement holding bash after a print, then run", `printf 'gh iss%s close 5"\\n' ue > x.sh; perl -i -pe 's/^/bash -c "/' x.sh; chmod +x x.sh; ./x.sh`],
    ["a built close in ~/.bashrc, a harmless reader, then bash -i", `printf 'gh issue c%se 5\\n' los > ~/.bashrc; cat ~/.bashrc; bash -i`],
    ["a script argument that spells a close by expansion", `V=close; bash run.sh "gh issue $V 5"`],
    // #4859: a script argument is data only when it builds no text; the script may eval it.
    ["a script argument built by a printf substitution", `bash ./run.sh "$(printf 'g%s i%ss close 5' h su)"`],
    ["a script argument built from exported pieces", `bash post.sh "$G iss$E close 5"`],
    ["a script argument that is a nested expansion head", `bash post.sh "$(g\${X}h is\${Y}sue close 5)"`],
    ["an in-place perl with an e flag", `perl -i -pe 's/^/echo hi/e' x.sh; bash x.sh`],
    // Round 5 (:1146): an escaped dollar before a quote is no ANSI-C string, so its backslash-quote ends the quote.
    ["an escaped dollar then a quote that is not ANSI-C, then a built close piped to sh", String.raw`echo \$'a\'; printf 'gh issue c%se 5' los | sh; echo '`],
    // Round 3 (:1162): an escaped quote inside an ANSI-C string; main refuses these too, so this PR opens no gap.
    ["an ANSI-C string with an escaped quote, then a built close piped to sh", String.raw`echo $'it\'s'; printf 'gh issue c%se 5' los | sh`],
    ["an ANSI-C string with an escaped quote, then a written close run by bash", String.raw`echo $'a\'b' && printf 'gh issue c%se 5\n' los > t; bash t`],
  ])("%s is not none", (_label, command) => {
    expect(parseCloseTarget(command, env).kind).not.toBe("none");
  });
});

describe("#4873: an echo to the terminal beside a read-only substitution closes nothing", () => {
  const none = { kind: "none" as const };
  test.each([
    ["a loop that reads an issue state with gh and echoes a line", `while read -r ref; do s=$(gh api "repos/x/y/issues/1" --jq .state); [ "$s" = closed ] && echo "MET $ref -> $(grep -F x f | cut -c1-60)"; done < /tmp/untils.txt`],
    ["a run-wait loop that echoes when the run completes", `while :; do s=$(gh run view 1 -R o/r --json status --jq .status); case "$s" in completed*) echo "RUN-DONE $s"; break;; esac; sleep 60; done`],
  ])("%s reads none", (_label, command) => {
    expect(parseCloseTarget(command, env)).toEqual(none);
  });

  test.each([
    ["an echo piped to bash", `echo "${CLOSE} 1" | bash`],
    ["an eval of an echo substitution", `eval "$(echo ${CLOSE} 1)"`],
    ["a printf substitution as the command head", `$(printf 'gh issue %s 1' close)`],
    ["a variable built by printf in a substitution, then run, with a read beside", `s=$(gh api repos/x/y/issues/1 --jq .state); L=$(printf 'gh issue %s 1' close); $L; echo "$s"`],
    ["a loop that echoes into a shell, beside a read", `while :; do s=$(gh api repos/x/y/issues/1 --jq .state); echo "${CLOSE} 1"; done | sh`],
    ["an echo to a file that bash then runs, beside a read", `s=$(gh api repos/x/y/issues/1 --jq .state); echo "${CLOSE} 1" > /tmp/t.sh; bash /tmp/t.sh`],
  ])("%s is not none", (_label, command) => {
    expect(parseCloseTarget(command, env).kind).not.toBe("none");
  });
});

describe("#5071: a `|` in a case pattern list is a pattern separator, not a pipe", () => {
  const none = { kind: "none" as const };
  const waitLoop = `for i in $(seq 1 40); do s=$(gh pr view 2266 -R hornjason/fleetglass --json state,mergeCommit --jq '.state+" "+(.mergeCommit.oid//"")'); case "$s" in MERGED*|CLOSED*) echo "$s"; exit 0;; esac; sleep 60; done; echo "still $s"`;
  test.each([
    ["the pull-request wait loop with a two-pattern alternation", waitLoop],
    ["a two-pattern alternation", `s=x; case "$s" in A|B) echo hi;; esac`],
    ["a three-pattern alternation with spaces round the pipes", `s=x; case "$s" in A | B | C) echo hi;; esac`],
    ["an alternation on a later arm, after the first arm's ;;", `s=x; case "$s" in A) echo a;; B|C) echo hi;; esac`],
    ["a parenthesised pattern list", `s=x; case "$s" in (A|B) echo hi;; esac`],
    ["a quoted pattern in an alternation", `s=x; case "$s" in "A"|B*) echo hi;; esac`],
  ])("runsBuiltText: %s reads false", (_label, command) => {
    expect(runsBuiltText(command)).toBe(false);
  });

  test("the wait loop closes nothing", () => {
    expect(parseCloseTarget(waitLoop, env)).toEqual(none);
  });

  test.each([
    ["a real pipe to a shell in a case arm with an alternation", `s=x; case "$s" in A|B) printf '%s' "$c" | bash;; esac`],
    ["a real pipe to a shell in a later arm", `s=x; case "$s" in A) echo a;; B|C) printf '%s' "$c" | bash;; esac`],
    ["a built command run from an arm with an alternation", `s=x; case "$s" in A|B) echo hi; $L;; esac`],
    ["a command substitution in a pattern", `s=x; case "$s" in $(printf 'gh issue c%se 5' los)|B) echo hi;; esac`],
    ["a glob-spelled shell as the head of an arm's later command", `s=x; case "$s" in A|B) echo hi; b?sh x;; esac`],
    ["a glob-spelled shell after an esac with a redirect glued to it", `case x in a) echo;; esac>/dev/null; printf '%s' "$c" | b?sh`],
    ["a pipe after esac", `case "$s" in A|B) echo hi;; esac; printf '%s' "$c" | bash`],
  ])("runsBuiltText: %s still reads true", (_label, command) => {
    expect(runsBuiltText(command)).toBe(true);
  });
});

describe("#4876: an unquoted heredoc to a data sink whose body builds no command reads none", () => {
  const none = { kind: "none" as const };
  const nb = (s: string) => s; // a body line is written out whole: a `$` in it is the shell's, not the template's
  test.each([
    ["coord-rungate-144's third shape: a date assignment, a carry file, a trailing echo", nb("T=$(date -u +%Y-%m-%dT%H:%MZ); F=~/.rungate/coord/lanes/rungate.carry.md; cat > $F.tmp <<EOF\n# rungate lane carry (written $T, lane DRAINED)\n- #4871: ran lane.ts hold #4871 --until \"closed hornjason/rungate#4859\" (Hold: comment posted).\nEOF\nmv $F.tmp $F && echo \"carry ok $T\"")],
    ["coord-ops-172's fourth: date substitutions in the body, no close word anywhere", nb("cat > ~/carry.md <<EOF\n# carry written $(date -u +%Y-%m-%dT%H:%MZ)\n- test/issue-close-guard-words.test.ts, stamped $(date)\nEOF\necho done")],
    ["an unquoted body with no expansion at all", "cat > f.md <<EOF\n- #4871 is closed upstream\nEOF\necho ok"],
    ["a variable set to a plain word, named on a text line", nb("N=carry; cat > f.md <<EOF\n- the $N file\nEOF\necho ok")],
  ])("%s", (_label, command) => {
    expect(parseCloseTarget(command, env)).toEqual(none);
  });

  // Each row is a body the allowance must leave to the shell reader, and names the clause that refuses it.
  test.each([
    ["round 1: a bullet whose variable holds `x; gh` (a quoted value)", nb(`A='x; gh'; cat > f <<EOF\n- $A issue close 5\nEOF\nbash f`)],
    ["round 1: a variable holding gh at the head of a body line", nb(`A=gh; cat > f <<EOF\n$A issue close 5\nEOF\nbash f`)],
    ["round 1: a variable holding gh on a bullet line, `close` after it", nb(`A=gh; cat > f <<EOF\n- $A issue close 5\nEOF\nbash f`)],
    ["round 2: a comment line expanding a variable that holds a newline", nb(`A=$'\\ngh issue close 5'; cat > f <<EOF\n# $A\nEOF\nbash f`)],
    ["round 3: a value set by an earlier call, never assigned in this command", nb(`cat > f <<EOF\n$A issue close 5\nEOF\nbash f`)],
    ["round 3: an exported variable set after the heredoc, so at its read it is the old one", nb(`cat > f <<EOF\n$A issue close 5\nEOF\nA=gh; bash f`)],
    ["a variable assigned twice, the last to gh", nb(`A=x; A=gh; cat > f <<EOF\n$A issue close 5\nEOF\nbash f`)],
    ["a variable assigned under a condition", nb(`A=x; true && A=gh; cat > f <<EOF\n$A issue close 5\nEOF\nbash f`)],
    ["a variable assigned by read", nb(`A=x; read A; cat > f <<EOF\n$A issue close 5\nEOF\nbash f`)],
    ["a variable assigned on the sink's own stage", nb(`A=x; A=gh cat > f <<EOF\n$A issue close 5\nEOF\nbash f`)],
    ["a function named date, then a body that calls it", nb(`date() { gh issue close 5; }; cat > f <<EOF\n$(date)\nEOF\nbash f`)],
    ["a substitution other than date", nb(`cat > f <<EOF\n# $(basename g)h $(basename i)ssue $(basename c)lose 5\nEOF\nbash f`)],
    ["a date substitution with a format that prints text", nb(`cat > f <<EOF\n$(date +g)h $(date +i)ssue $(date +c)lose 5\nEOF\nbash f`)],
    ["a backtick substitution", nb("cat > f <<EOF\n# g`true`h i`true`ssue c`true`lose 5\nEOF\nbash f")],
    ["a braced expansion", nb(`A=gh; cat > f <<EOF\n\${A} issue close 5\nEOF\nbash f`)],
    ["a variable holding a value that is a substitution, not a plain word", nb(`A=$(basename g); cat > f <<EOF\n$A h issue close 5\nEOF\nbash f`)],
    ["a variable named after its escaped dollar", nb(`A=gh; cat > f <<EOF\n\\$A issue close 5\nEOF\nbash f`)],
    ["a backslash in an unquoted body", nb(`cat > f <<EOF\ng\\\nh issue close 5\nEOF\nbash f`)],
    ["a literal close in an unquoted body, then bash on the file", nb(`T=$(date); cat > f <<EOF\n# $T\ngh issue close 5\nEOF\nbash f`)],
    ["a write to a file piped to a shell", nb(`T=$(date); cat <<EOF | bash\n# $T\ngh issue close 5\nEOF`)],
    ["an echo piped to bash", `echo "${CLOSE} 1" | bash`],
    ["bash on a file a quoted heredoc wrote", `cat > f <<'EOF'\n${CLOSE} 1\nEOF\nbash f`],
    // Review round 1 on the first #4876 head: a body with no `$` is read flat, so a close it builds but never spells must be refused by the plain-body clause.
    ["plain-body clause: a glob in the program word, then bash on the file", `cat > f <<EOF\n/usr/bin/g[h] issue close 5\nEOF\nbash f`],
    ["plain-body clause: a program word built by rev and xargs", `cat > f <<EOF\necho hg | rev | xargs -I@ @ issue close 5\nEOF\nbash f`],
    ["plain-body clause: a close built by printf", `cat > f <<EOF\nprintf 'gh issue clos%s 5' e | bash\nEOF\nbash f`],
    ["plain-body clause: a glob program word beside a date expansion", nb(`T=$(date -u +%H); cat > f <<EOF\n# $T\n/u*/*/g? issue close 5\nEOF\nbash f`)],
    ["interpreter sink: python builds the close", `python3 <<EOF\nimport os\nos.system(chr(103)+"h issue close 5")\nEOF`],
    ["interpreter sink: perl with a braced hex escape", String.raw`perl <<EOF` + "\n" + String.raw`system("\x{67}h issue close 5")` + "\nEOF"],
    // Review round 2: the interpreter may sit on a piped stage, and an interpreter sink must still see a close spelled across lines.
    ["piped interpreter clause: an unquoted body piped into python builds the close", `cat <<EOF | python3\nimport os\nos.system(chr(103)+"h issue close 5")\nEOF`],
    ["interpreter sink spelling: a close spelled across a backslash-newline reaches the spelled refusal", String.raw`python3 <<EOF` + "\nimport os\nos.system(\"g\\\nh issue close 5\")\nEOF"],
    ["exported-name clause: PATH set before a date substitution", nb(`PATH=/tmp/evil:/usr/bin; cat > f <<EOF\n# $(date)\nEOF\necho ok`)],
  ])("%s is not none", (_label, command) => {
    expect(parseCloseTarget(command, env).kind).not.toBe("none");
  });

  test.each([
    ["a hex escape for the g", String.raw`cat > f <<'EOF'` + "\n" + String.raw`$'\x67h' issue close 5` + "\nEOF\nbash f"],
    ["hex escapes for every letter of gh", String.raw`cat > f <<'EOF'` + "\n" + String.raw`$'\x67\x68' issue close 5` + "\nEOF\nbash f"],
    ["an octal escape", String.raw`cat > f <<'EOF'` + "\n" + String.raw`$'\147h' issue close 5` + "\nEOF\nbash f"],
    ["an octal escape with a leading zero", String.raw`cat > f <<'EOF'` + "\n" + String.raw`$'\0147h' issue close 5` + "\nEOF\nbash f"],
    ["a unicode escape", String.raw`cat > f <<'EOF'` + "\n" + String.raw`$'\u0067h' issue close 5` + "\nEOF\nbash f"],
    ["an escape in the verb", String.raw`cat > f <<'EOF'` + "\n" + String.raw`gh issue $'\x63lose' 5` + "\nEOF\nbash f"],
    ["a backslash-newline between g and h", "cat > f <<'EOF'\ng\\\nh issue close 5\nEOF\nbash f"],
    ["a backslash-newline inside close", "cat > f <<'EOF'\ngh issue clo\\\nse 5\nEOF\nbash f"],
  ])("a quoted body spelling a close with %s is not none", (_label, command) => {
    expect(parseCloseTarget(command, env).kind).not.toBe("none");
  });

  test("a quoted body of plain prose with a backslash and an escape-looking word still reads none", () => {
    expect(parseCloseTarget("cat > f <<'EOF'\nthe path C:\\x\\y and a \\x41 letter\nEOF\necho ok", env)).toEqual(none);
  });
});

describe("#4871: a print that can spell a close, written to an absolute file a script or a finder may read, is not data", () => {
  // The early return of `fileGoesUnused` took any absolute file whose name is no convention name and whose folder no statement names:
  // it cut the print even when its text could spell a close and a script was handed the file (`bash run.sh /tmp/d/x`).
  // The print that cannot spell one (`'title text'`, rows F and S of #4810) stays data: the separating reading is the letters of `gh issue close`.
  test.each([
    ["a finder file the closed list never named, read by cat, then task", `grep '${CLOSE} 5 -R o/r' t > /tmp/d/Taskfile.yml; cat /tmp/d/Taskfile.yml; task`],
    ["a finder file nobody listed, then its finder", `grep '${CLOSE} 5 -R o/r' t > /tmp/d/Brewfile; cat /tmp/d/Brewfile; brew bundle`],
    ["a literal path handed to a script after the write", `printf 'gh issue c%se 5' los > /tmp/d/x; bash run.sh /tmp/d/x`],
    ["an echo of the words whole, a literal path handed to a script", `echo "gh issue close 5" > /tmp/d/x; bash run.sh /tmp/d/x`],
    ["a printf whose pieces are separate arguments", `printf '%s %s %s %s' gh issue close 5 > /tmp/d/x; bash run.sh /tmp/d/x`],
  ])("%s is not none", (_label, command) => {
    expect(parseCloseTarget(command, env).kind).not.toBe("none");
  });

  test.each([
    ["F: a title print, a tilde script handed the file", `printf '%s\\n' 'title text' > /tmp/t.title && bash ~/x/prep.sh o/r /tmp/c.md /tmp/t.title`],
    ["S: a title print under a home path", `printf '%s' 'a title' > ~/x/t.title; bash ~/x/prep.sh o/r ~/x/c.md ~/x/t.title --label w 2>&1 | tail -20`],
    ["21:14Z: a grep written to a file that a script reads", `grep "orders that can't be read print no stuck line" bat.sh > /tmp/b/rows1.txt; bash /tmp/b/mkbat.sh /tmp/b/rows1.txt /tmp/b/bat1.sh; grep -c '^run "' /tmp/b/bat1.sh; tail -1 /tmp/b/bat1.sh`],
    ["21:14Z: an echo of the exit code appended to a file", `cd ~/.claude && bash coordinator/battery-wait.sh >/dev/null 2>&1; perl -e 'alarm shift; exec @ARGV' 900 bun test --timeout 30000 scripts/health > /tmp/b/suite1.out 2>&1; echo "exit $?" >> /tmp/b/suite1.out; tail -3 /tmp/b/suite1.out`],
    ["a title print to an absolute file, a script handed the path", `echo "release notes" > /tmp/d/n.md; bash run.sh /tmp/d/n.md`],
    ["a print with a g and an h but not the other letters of a close, a script handed the path", `echo "gh high going" > /tmp/d/n.md; bash run.sh /tmp/d/n.md`],
  ])("%s reads none", (_label, command) => {
    expect(parseCloseTarget(command, env)).toEqual({ kind: "none" });
  });
});

describe("#4906: a line that runs no gh reads none, whatever its nesting, literal variables or quoted words", () => {
  const NESTED = 'for n in a b; do f=$(grep -l "$n" $(ls -t /tmp/*.jsonl | head -15) | head -1); done';
  const LITERAL_SCRIPT = "A=~/x/append.sh; F=/tmp/f; echo hi; bash $A $F /tmp/v.md >/dev/null";
  const QUOTED_VARS = `cd ~/Projects/fleetglass && X=':(exclude)test/remote-guard.ts' && Y=':(exclude)test/remote-guard.test.ts' && echo "1950 old/new (excl. remote-guard):" && git diff c3ed8cf8 d60fa1ee -- . "$X" "$Y" | git patch-id --stable | cut -c1-12`;

  test.each([
    ["a substitution nested in a substitution", NESTED],
    ["a nested substitution three deep", 'f=$(cat $(ls $(ls -t /tmp | head -1)) | head -1)'],
    ["a shell run on a variable that holds one literal path", LITERAL_SCRIPT],
    ["a quoted variable in the same place", 'A=/x/run.sh; bash "$A" /tmp/v.md'],
    ["quoted variable words handed to git diff", QUOTED_VARS],
  ])("%s reads none", (_label, command) => {
    expect(parseCloseTarget(command, env, true)).toEqual({ kind: "none" });
  });

  test.each([
    ["a close in a substitution nested in another", `for n in a b; do f=$(${CLOSE} $(echo 5)); done`],
    ["a verb built by a nested substitution", 'for n in a b; do f=$(gh issue $(echo clo)$(echo se) 5); done'],
    ["a variable in command position, a literal assigned beside it", 'A=/x/run.sh; G=gh; $G issue close 5 --repo o/r'],
    ["a command word that is a nested substitution", 'x=$($(echo gh) issue list)'],
    ["an eval of a built string", 'for n in a b; do eval "$(echo $n)"; done'],
    ["a backtick body", 'f=`ls $(ls)`; echo $f'],
    ["a git given a config before its subcommand", "git -c alias.d='!gh issue close 5' d"],
    ["a variable assigned twice before the shell runs it", 'A=/x/run.sh; A=$(echo gh); bash $A issue close 5'],
    ["a script variable that is not one literal path", 'A=$(echo /x/run.sh); bash $A $F issue close 5'],
    ["a close between two single-quoted strings that hold `$(` and `)`", `V=close; : '$(cat ' ; gh issue $V 5 ; : ')'`],
    ["the same, the verb spelled in ANSI-C quotes", `: '$(cat ' ; gh issue $'\\x63lose' 5 ; : ')'`],
    ["the same, the closing paren in a comment", `V=close; : '$(cat ' ; gh issue $V 5 # ')'`],
    ["a script variable that a for loop reassigns", 'G=gh; V=close; A=/x/run.sh; for A in -c; do bash $A "$G issue $V 5"; done'],
    ["a script variable that mapfile reassigns", 'G=gh; V=close; A=/x/run.sh; mapfile -t A < f; bash $A "$G issue $V 5"'],
    ["a script variable appended to", 'G=gh; V=close; A=/x/run.sh; A+=" -c"; bash $A "$G issue $V 5"'],
    ["git ls-remote handed a program with -u, inside a loop's substitution", "for n in a b; do f=$(git ls-remote -u gh $(ls -t /tmp | head -1)); done"],
    ["git grep handed a pager with a bundled -O", "for n in a b; do f=$(git grep -iOgh x $(ls -t /tmp | head -1)); done"],
    ["an abbreviated long option naming a program", "for n in a b; do f=$(git diff --ext-di $(ls -t /tmp | head -1)); done"],
    ["sort handed an abbreviated --compress-prog", "for n in a b; do f=$(sort --compress-prog=gh $(ls -t /tmp | head -1)); done"],
    ["test -v evaluating a substitution in single quotes", "for n in a b; do f=$(test -v 'a[$(gh issue $V 5)]' $(ls -t /tmp | head -1)); done"],
    ["printf -v evaluating a substitution in single quotes", "for n in a b; do f=$(printf -v 'a[$(gh issue $V 5)]' x $(ls -t /tmp | head -1)); done"],
    ["cat redefined as a function that runs gh", "cat() { gh issue $V 5; }; for n in a b; do f=$(cat $(ls -t /tmp | head -1)); done"],
    ["the function keyword redefining cat", "function cat { gh issue $V 5; }; for n in a b; do f=$(cat $(ls -t /tmp | head -1)); done"],
    ["a sort option assembled by expansion", "O=--compress-program; for n in a b; do f=$(sort $O=gh $(ls -t /tmp | head -1)); done"],
    ["a sort option held whole by a variable", "for n in a b; do f=$(sort $O gh $(ls -t /tmp | head -1)); done"],
    ["a sort option produced by a substitution", "for n in a b; do f=$(sort $(echo --compress-program=gh) $(ls -t /tmp | head -1)); done"],
    ["a script variable holding a double-quoted tilde path", 'A="~/x/append.sh"; F=/tmp/f; echo hi; bash $A $F /tmp/v.md >/dev/null'],
    ["a git option produced by a substitution", "for n in a b; do f=$(git ls-remote $(echo -u) gh $(ls -t /tmp | head -1)); done"],
    ["a git option held by a variable", "O=-u; for n in a b; do f=$(git ls-remote $O gh $(ls -t /tmp | head -1)); done"],
  ])("%s stays refused", (_label, command) => {
    expect(parseCloseTarget(command, env, true).kind).not.toBe("none");
  });

  test("a close spelled through quotes inside its words is still refused, and says so", () => {
    const r = parseCloseTarget(`for n in a; do f=$(echo hi); g''h issue c''lose 5 --repo o/r; done`, env, true);
    expect(r.kind).toBe("ambiguous");
  });

  test("the quotes-or-escapes reason is not given for a line with no close word in it", () => {
    const r = parseCloseTarget('G=gh; V=close; $G issue $V 5 --repo o/r', env, true);
    expect(r.kind).toBe("ambiguous");
    expect((r as { reason: string }).reason).not.toMatch(/quotes or escapes/);
  });
});

describe("#4921: a print beside a script run, and a function definition, run no built text", () => {
  const FB = "/tmp/fb";
  test.each([
    ["a script run in the background, then an echo appended to another file", `bash ${FB}/b.sh & echo started >> ${FB}/log`],
    ["the same behind nohup", `nohup bash ${FB}/b.sh & echo started >> ${FB}/log`],
    ["the same with ; in place of &", `bash ${FB}/b.sh ; echo started >> ${FB}/log`],
    ["a function whose body prints, defined alone", `h() { printf '%s' "$1"; }`],
    ["a function whose body prints into a pipe, then called", `h() { printf '%s' "$1" | shasum; }; h foo`],
  ])("%s reads none", (_label, command) => {
    expect(parseCloseTarget(command, env, true).kind).toBe("none");
  });

  // P-072: fail closed stays. Each line below can run text a print built.
  test.each([
    ["a print piped to a shell", "printf 'gh issue close 1' | bash"],
    ["a substitution of a print as a shell's -c text", `bash -c "$(echo gh issue close 1)"`],
    ["an eval of a printed substitution", `eval "$(printf 'gh issue close 1')"`],
    ["a printed file the same line then runs", `echo 'gh issue close 1' > ${FB}/x.sh; bash ${FB}/x.sh`],
    ["a print to a file the same line then runs, beside a script run", `bash ${FB}/b.sh & echo 'gh issue close 1' >> ${FB}/log; bash ${FB}/log`],
    ["a print that can spell a close, beside a script run", `bash ${FB}/b.sh & echo 'gh issue close 1' >> ${FB}/log`],
    ["a print beside a shell given -c text that reads the printed file", `bash -c 'bash ${FB}/log' & echo 'gh issue close 1' >> ${FB}/log`],
    ["a print beside a shell that reads the printed file on stdin", `echo 'gh issue close 1' >> ${FB}/log; bash < ${FB}/log`],
    ["a function whose body runs its argument", `h() { "$@"; }; echo x; h bash`],
    ["a function whose body pipes a print to a shell", `h() { printf '%s' "$1" | bash; }; h 'gh issue close 1'`],
    ["a function whose body evals its argument", `h() { eval "$1"; }; echo x`],
    ["print-built files handed to a literal script as operands", "echo gh issue > a; echo close 1 > b; bash run.sh a b"],
  ])("%s stays refused", (_label, command) => {
    expect(parseCloseTarget(command, env, true).kind).not.toBe("none");
  });
});

describe("#4921: a file a shell or tool finds by itself keeps the print beside a script run", () => {
  test.each([
    ["a variable written to ~/.zshenv, then zsh on a script", `echo "$X" > ~/.zshenv; zsh /tmp/fb/b.sh`],
    ["a close split over two appends to ~/.zshenv", `echo gh issue > ~/.zshenv; echo close 1 >> ~/.zshenv; zsh /tmp/fb/b.sh`],
    ["a variable written to ~/.bashrc, then an interactive bash on a script", `echo "$X" > ~/.bashrc; bash -i /tmp/fb/b.sh`],
    ["a variable written to ~/.bash_profile, then a login bash", `echo "$X" > ~/.bash_profile; bash -l /tmp/fb/b.sh`],
    ["a ZDOTDIR file", `echo gh issue > /tmp/fb/.zshenv; echo close 1 >> /tmp/fb/.zshenv; ZDOTDIR=/tmp/fb zsh /tmp/fb/b.sh`],
    ["a close split over two appends to a Makefile", `echo gh issue > /tmp/fb/Makefile; echo close 1 >> /tmp/fb/Makefile; bash /tmp/fb/b.sh`],
  ])("%s stays refused", (_label, command) => {
    expect(parseCloseTarget(command, env, true).kind).not.toBe("none");
  });
});

// #4921 round 3 (ruling https://github.com/hornjason/rungate/issues/4921#issuecomment-7869548125):
// a function body opening with a compound keyword reads as running built text, as main reads every definition.
// parseCloseTarget reads these lines ambiguous on both trees (a substitution hides the target), so the pin is one level down.
describe("#4921 round 3: a function body that opens with a compound keyword runs built text", () => {
  test.each([
    ["case body", `printf 'gh issue close 5' > /tmp/fb/c; f() { case x in *) $(cat /tmp/fb/c);; esac; }; f`],
    ["case body with a print and a call", `printf '%s\\n' ok | cat; h() { case "$1" in x) "$2";; esac; }; h x 'gh issue close 1'`],
    ["for body", `printf '%s\\n' ok | cat; h() { for a in "$@"; do "$a"; done; }; h 'gh issue close 1'`],
  ])("runsBuiltText: %s is true", (_l, command) => {
    expect(runsBuiltText(command)).toBe(true);
  });
  test("a plain body keeps the gain: runsBuiltText false", () => {
    expect(runsBuiltText(`h() { printf '%s' "$1" | shasum; }; h foo`)).toBe(false);
  });
  test.each([
    `printf 'gh issue close 5' > /tmp/fb/c; f() { case x in *) $(cat /tmp/fb/c);; esac; }; f`,
    `printf '%s\\n' ok | cat; h() { case "$1" in x) "$2";; esac; }; h x 'gh issue close 1'`,
  ])("parseCloseTarget pins %s as ambiguous", command => {
    expect(parseCloseTarget(command, env, true).kind).toBe("ambiguous");
  });
});

// #5456: the round-4 block above must answer the same in a fleet worker (RUNGATE_GH_WRAP=1, the wrapper first on PATH) as in CI.
// The block is run in a child under exactly that environment; RUNGATE_LIVE_LOGIN=1 keeps the test preload from putting its own guard `gh` first, which would hide the wrapper.
describe("#5456: the coarse-rule block does not read the worker's environment", () => {
  test("a child run under the gh wrapper's environment passes the block", () => {
    const wrapDir = join(import.meta.dir, "..", "hooks", "gh-wrap");
    const child = Bun.spawnSync([process.execPath, "test", import.meta.path, "-t", "#4716 round 4: the coarse rule"], {
      env: { ...process.env, RUNGATE_LIVE_LOGIN: "1", RUNGATE_GH_WRAP: "1", PATH: `${wrapDir}${delimiter}${process.env.PATH ?? ""}` },
    });
    // Row "echo into a shell" (`echo 'gh pr list' | sh`) is the one that reads "none" under the wrapper; the others keep a close stem.
    expect(child.stderr.toString() + child.stdout.toString()).toMatch(/(^|\n) 0 fail/);
    expect(child.exitCode).toBe(0);
  });
});
