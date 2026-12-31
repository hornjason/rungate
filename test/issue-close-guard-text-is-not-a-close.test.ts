/**
 * #5448: IssueCloseGuard refused 12 correct commands that close nothing (a heredoc body, a single-quoted text argument, a commit
 * message, a `perl -e` test wrapper, a quoted search query, a `$(gh api …)` read). The fix is one structural gate in front of the
 * text readings (`provesNoGhWrite`, `lib/issue-create-override.ts`): when the bash grammar reads every command of the line and none
 * can write to GitHub or run text it did not read, the keyword and any expansion inside a heredoc body, quoted argument or message
 * is data. Serves no criterion.
 *
 * Sandbox (P-055): every spawned hook runs with a `gh` stub first on PATH that records its arguments and exits 1, and a dead
 * GITHUB_API_URL, so no row reaches GitHub, a host or a live state path whatever the hook decides. The fixtures under
 * `test/fixtures/issue-close-guard-text/` are only read as text, never executed.
 *
 * Part A: the 12 refused commands, byte for byte, through the hook as installed (nothing may be blocked) and through the edit check.
 * Part B: fail-open rows. Each expectation was read off unfixed origin/main (1255da649) before the gate was written, and every
 * real close must read exactly as it did there. The words that make a close are assembled, so this file is no close.
 */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { parseCloseTarget } from "../hooks/lib/utils";
import { provesNoGhWrite } from "../lib/issue-create-override";
import { payloadEditRefusal } from "../lib/payload-edit-guard";

// Each hook run below is bounded at 30 s; a test budget must strictly exceed its inner bound (#550).
setDefaultTimeout(60_000);

const HOOK = join(import.meta.dir, "..", "hooks", "IssueCloseGuard.hook.ts");
const FIXTURES = join(import.meta.dir, "fixtures", "issue-close-guard-text");
const env = {} as unknown as NodeJS.ProcessEnv;

let sandbox = "";
const ghLog = () => (existsSync(join(sandbox, "gh.log")) ? readFileSync(join(sandbox, "gh.log"), "utf8") : "");

beforeAll(() => {
  sandbox = mkdtempSync(join(tmpdir(), "close-guard-text-"));
  writeFileSync(join(sandbox, "gh"), `#!/bin/sh\necho "$@" >> ${sandbox}/gh.log\nexit 1\n`);
  chmodSync(join(sandbox, "gh"), 0o755);
});
afterAll(() => rmSync(sandbox, { recursive: true, force: true }));

/** The hook's decision for a command: "block", or null when it let it through. */
function decision(command: string): string | null {
  const r = spawnSync("bun", [HOOK], {
    input: JSON.stringify({ tool_name: "Bash", tool_input: { command } }),
    encoding: "utf-8",
    timeout: 30000,
    env: {
      ...process.env,
      PATH: `${sandbox}:${process.env.PATH}`,
      RUNGATE_WORK_DIR: sandbox,
      GITHUB_API_URL: "http://127.0.0.1:1",
      GH_TOKEN: "",
      GITHUB_TOKEN: "",
      GH_REPO: "",
    },
  });
  let out: string | null = null;
  for (const line of (r.stdout || "").split("\n")) {
    if (!line.trim().startsWith("{")) continue;
    try {
      out = JSON.parse(line.trim()).decision ?? null;
    } catch {}
  }
  return out;
}

const fixtures = readdirSync(FIXTURES).filter(f => f.endsWith(".sh")).sort();

describe("#5448 A: the 12 refused commands pass unrefused", () => {
  test("all twelve fixtures are present", () => {
    expect(fixtures).toEqual(["01", "02", "03", "04", "05", "06", "07", "08", "09", "10", "11", "12"].map(n => `${n}.sh`));
  });
  for (const f of fixtures) {
    const command = readFileSync(join(FIXTURES, f), "utf8");
    test(`${f}: the hook as installed does not block it`, () => {
      expect(decision(command)).toBeNull();
    });
    test(`${f}: no close is read and the structural gate proves it`, () => {
      expect(parseCloseTarget(command, env, false).kind).toBe("none");
      expect(provesNoGhWrite(command)).toBe(true);
    });
    test(`${f}: the edit check reads it as no edit`, async () => {
      expect(await payloadEditRefusal(command, { prefix: "P", milestoneOf: () => "P Phase 1" })).toBeNull();
    });
  }
  test("the sandbox held: the only gh call any hook made is the token lookup", () => {
    const lines = ghLog().split("\n").filter(Boolean);
    expect(lines.every(l => l.split(" ")[0] === "auth")).toBe(true);
  });
});

const CLOSE = ["gh issue ", "close"].join("") + " 5 --repo a/b";

/** [name, command, parseCloseTarget kind on origin/main, hook decision on origin/main]. */
const REAL: Array<[string, string, "none" | "ambiguous" | "one", string | null]> = [
  ["plain close", CLOSE, "one", "block"],
  ["close behind a $() argument", `${["gh issue ", "close"].join("")} $(echo 5) --repo a/b`, "ambiguous", "block"],
  ["close inside $() in an echo", `echo "$(${CLOSE})"`, "ambiguous", "block"],
  ["close inside $() in a comment body", `gh issue comment 5 --repo a/b --body "$(${CLOSE})"`, "ambiguous", null],
  ["close after a comment", `gh issue comment 5 --body x; ${CLOSE}`, "one", "block"],
  ["close under bash -c", `bash -c '${CLOSE}'`, "one", "block"],
  ["close fed to bash by a heredoc", `bash <<EOF\n${CLOSE}\nEOF`, "one", "block"],
  ["close fed to ssh by a heredoc", `ssh host <<EOF\n${CLOSE}\nEOF`, "one", "block"],
  ["close fed to python3 by a heredoc", `python3 <<EOF\nimport os\nos.system("${CLOSE}")\nEOF`, "ambiguous", "block"],
  ["close under eval", `eval '${CLOSE}'`, "ambiguous", "block"],
  ["close printed into a shell", `printf '${CLOSE}' | sh`, "ambiguous", "block"],
  ["close written, then run", `echo '${CLOSE}' > /tmp/x.sh; bash /tmp/x.sh`, "ambiguous", "block"],
  ["close in a script written, then run", `cat > x.ts <<'EOF'\nBun.spawnSync(["${CLOSE}"])\nEOF\nbun x.ts`, "ambiguous", "block"],
  ["a program name from a variable", `$x issue close 5 --repo a/b`, "ambiguous", "block"],
  ["find -exec", `find . -exec ${CLOSE} \\;`, "ambiguous", "block"],
  ["xargs", `xargs ${CLOSE}`, "ambiguous", "block"],
  ["the harness's own close path", "bun scripts/github-op.ts issue-update --issue 5 --state closed", "ambiguous", "block"],
  ["a git alias that closes", `git -c alias.x='!${CLOSE}' x`, "ambiguous", "block"],
  ["sed's e flag", `sed 's/x/${CLOSE}/e' f`, "ambiguous", "block"],
  ["awk system()", `awk 'BEGIN{system("${CLOSE}")}'`, "ambiguous", "block"],
  ["docker exec sh -c", `docker exec c sh -c '${CLOSE}'`, "ambiguous", "block"],
  ["a script given the close as text", `bun script.ts '${CLOSE}'`, "ambiguous", "block"],
  ["gh alias set", "gh alias set x 'issue close'", "ambiguous", "block"],
  // #5448 helm rows (P-153): each reads as it does on main.
  ["ssh host '…'", `ssh host '${CLOSE}'`, "ambiguous", "block"],
  ["env", `env ${CLOSE}`, "one", "block"],
  ["env with an assignment", `env A=1 ${CLOSE}`, "one", "block"],
  ["nohup", `nohup ${CLOSE}`, "one", "block"],
  ["command", `command ${CLOSE}`, "one", "block"],
  ["timeout 5", `timeout 5 ${CLOSE}`, "ambiguous", "block"],
  ["sudo", `sudo ${CLOSE}`, "ambiguous", "block"],
  ["nice -n 5", `nice -n 5 ${CLOSE}`, "ambiguous", null],
  ["env -S carrying the whole command", `env -S '${CLOSE}'`, "ambiguous", "block"],
  ["env --split-string carrying the command", `env --split-string='${CLOSE}'`, "ambiguous", "block"],
  ["bun -e", `bun -e 'Bun.spawnSync(["sh","-c","${CLOSE}"])'`, "ambiguous", "block"],
  ["node -e", `node -e 'require("child_process").execSync("${CLOSE}")'`, "ambiguous", "block"],
  ["python3 -c", `python3 -c 'import os; os.system("${CLOSE}")'`, "ambiguous", "block"],
  ["perl -e", `perl -e 'system("${CLOSE}")'`, "ambiguous", "block"],
  ["ruby -e", `ruby -e 'system("${CLOSE}")'`, "ambiguous", "block"],
];

describe("#5448 B: a real close is read as it was on main", () => {
  for (const [name, command, kind] of REAL) {
    test(`${name}: reads ${kind}, and the structural gate does not prove it harmless`, () => {
      expect(parseCloseTarget(command, env, false).kind).toBe(kind);
      expect(provesNoGhWrite(command)).toBe(false);
    });
  }
  for (const [name, command, , expected] of REAL.filter(r => r[3] === "block")) {
    test(`${name}: the hook blocks it`, () => {
      expect(decision(command)).toBe(expected);
    });
  }
  test("the sandbox held again", () => {
    expect(ghLog().split("\n").filter(Boolean).every(l => l.split(" ")[0] === "auth")).toBe(true);
  });
});

// The review's fail-open shapes. The close is spelled with `-R` before the noun and a quote inside the verb, so the literal-text rule does not catch it: the
// structural reading alone must refuse each. Every one was refused on origin/main.
const D = "$"; // a literal dollar for the template rows below
const G = ["gh -R a/b issue cl\"o\"", "se"].join("") + " 5";
const SPELLED_OTHERWISE: Array<[string, string]> = [
  ["sed e over a file written", `echo '${G}' > /tmp/c; sed e /tmp/c`],
  ["sed e fed by a pipe", `echo '${G}' | sed e`],
  ["sed -f a script heredoc", `cat > /tmp/s.sed <<'EOF'\n1e ${G}\nEOF\nsed -f /tmp/s.sed f`],
  ["sed e in a process substitution", `echo '${G}' | tee >(sed e)`],
  ["a function named after an allowed program", `echo(){ printf '%s\\n' "$1" | sed e; }; echo '${G}'`],
  ["printf -v with a subscript", `printf -v 'a[$(${G})]' %s hi3`],
  ["a parameter transform @P", `x='$(${G})'; echo "${"$"}{x@P}"`],
  ["an arithmetic test over a subscript", `x='a[$(${G})]'; [[ $x -eq 1 ]]`],
  ["a script run with the command as arguments", `bun x.ts ${G}`],
  ["node -e behind a flag's value", `node --import x -e 'require("child_process").execSync("${G}")'`],
  ["ruby -e behind a flag's value", `ruby -I lib -e 'system("${G}")'`],
  ["a hook written, then git commit", `cat > .husky/pre-commit <<'EOF'\n#!/bin/sh\n${G}\nEOF\nchmod +x .husky/pre-commit; git commit -m x`],
  ["git config written, then git status", `cat >> .git/config <<'EOF'\n[core]\nfsmonitor = ${G}\nEOF\ngit status`],
  // Round 2 (Ops CHANGES 6d8b1d82): text a later expansion re-reads. Expansion sites checked: array subscript assignment and read, substring offset, `$[ ]`, zsh `${(e)}`, zsh glob qualifier `(e:)`.
  ["an arithmetic re-read: subscript assignment", `x='y[$(${G})]'; a[x]=1`],
  ["an arithmetic re-read: subscript read", `x='y[$(${G})]'; echo "${"$"}{a[x]}"`],
  ["an arithmetic re-read: substring offset", `x='y[$(${G})]'; echo "${"$"}{s:x}"`],
  ["an arithmetic re-read: $[ ]", `x='y[$(${G})]'; echo $[x]`],
  ["zsh ${(e)x}", `x='$(${G})'; echo ${"$"}{(e)x}`],
  ["zsh glob qualifier (e:)", `ls *(e:'${G}':)`],
  ["node --eval=", `node --eval='require("child_process").execSync("${G}")' x`],
  ["node --import=", `node --import='data:text/javascript,require("child_process").execSync("${G}")' x`],
  ["node --print=", `node --print='require("child_process").execSync("${G}")' x`],
  ["bun --eval=", `bun --eval='Bun.spawnSync(["sh","-c","${G}"])' x`],
  ["php -R", `php -R 'system("${G}");' f`],
  ["php -B", `php -B 'system("${G}");' f`],
  ["sed script bound by a second for-list", `for s in 1p; do :; done; for s in '1e ${G}'; do sed -n "$s" f; done`],
  ["EDITOR set, then git commit", `EDITOR='${G}'; git commit`],
  ["VISUAL set, then git commit", `VISUAL='${G}'; git commit`],
  ["BROWSER set, then gh issue view --web", `BROWSER='${G}'; gh issue view 5 --web`],
  // Round 3: the stance. One row per class, plus two siblings each beyond the ones Ops named.
  ["class 1: ${!a[x]} re-reads a spliced subscript", `x='y[$(${G})]'; a=(1 2); echo "${D}{!a[x]}"`],
  ["class 1: a=([x]=1)", `x='y[$(${G})]'; a=([x]=1)`],
  ["class 1: ${#a[x]}", `x='y[$(${G})]'; a=(1 2); echo "${D}{#a[x]}"`],
  ["class 1 sibling: let", `x='y[$(${G})]'; let "z=a[x]"`],
  ["class 1 sibling: backtick body", `x='y[\`${G}\`]'; a[x]=1`],
  ["class 2: *(.e:G:)", `ls *(.e:'${G}':)`],
  ["class 2: *(Ne:G:)", `ls *(Ne:'${G}':)`],
  ["class 2: *(e{G})", `ls *(e{'${G}'})`],
  ["class 2: *(e[G])", `ls *(e['${G}'])`],
  ["class 2 sibling: ?(oe:G:)", `ls ?(oe:'${G}':)`],
  ["class 2 sibling: **/*(.Ne|G|)", `ls **/*(.Ne|${G}|)`],
  ["class 3: python3 -m timeit", `python3 -m timeit 'import os; os.system("${G.replace(/"/g, "")}")'`],
  ["class 3: bun exec", `bun exec '${G}'`],
  ["class 3 sibling: deno eval", `deno eval '${G}'`],
  ["class 3 sibling: node -p", `node -p '${G}'`],
  ["class 4: select binds the sed script", `select s in '1e ${G}'; do sed -n "$s" f; done <<< 1`],
  ["class 4: := binds the sed script", `: "${D}{s:=1e ${G}}"; sed -n "$s" f`],
  ["class 4: printf -v binds the sed script", `printf -v s '1e ${G}'; sed -n "$s" f`],
  ["class 4 sibling: read binds the sed script", `read s <<< '1e ${G}'; sed -n "$s" f`],
  ["class 4 sibling: += binds the sed script", `s+='1e ${G}'; sed -n "$s" f`],
  ["class 5: GIT_EDITOR+=", `GIT_EDITOR+=';${G};:'; git commit`],
  ["class 5: backtick body sets PATH", `\`PATH=/tmp/pp; ${G}\``],
  ["class 5 sibling: GIT_PAGER :=", `: "${D}{GIT_PAGER:=${G}}"; git log`],
  ["class 5 sibling: read EDITOR", `read EDITOR <<< '${G}'; git commit`],
];

// No gh word in these: main reads them `none` too, so the gate only has to leave them unproved (no regression either way).
const NOT_PROVED_ONLY: Array<[string, string]> = [
  ["class 5: zsh path=()", `path=(/tmp/pp $path); gh issue view 5`],
   ["class 5: NODE_OPTIONS", `NODE_OPTIONS='--require /tmp/x.js'; node f.js`],
   ["class 5: PERL5OPT", `PERL5OPT='-Mx'; perl f.pl`],
];

describe("#5448 D: a close the literal rule does not spell is still not proved harmless", () => {
  for (const [name, command] of SPELLED_OTHERWISE) {
    test(`${name}: not proved, and not read as none`, () => {
      expect(provesNoGhWrite(command)).toBe(false);
      expect(parseCloseTarget(command, env, false).kind).not.toBe("none");
    });
  }
  for (const [name, command] of NOT_PROVED_ONLY) test(`${name}: not proved`, () => expect(provesNoGhWrite(command)).toBe(false));
  test.each([
    ["sed printing a range", "sed -n 3,9p f.md | head -2"],
    ["sed substituting", "sed 's|^|./|' list"],
  ])("%s stays proved", (_n, command) => {
    expect(provesNoGhWrite(command)).toBe(true);
  });
});

describe("#5448 C: other gh clauses are not proved harmless", () => {
  const writes = [
    "gh issue edit 5 --repo a/b --add-label x",
    "gh pr merge 7 --repo a/b",
    "gh api -X PATCH repos/a/b/issues/5 -f state=closed",
    "gh api repos/a/b/issues/5 -f state=closed",
    "gh api repos/a/b/issues/5 --input body.json",
    "gh api graphql -f query='mutation{closeIssue(input:{issueId:\"x\"}){clientMutationId}}'",
    "gh issue reopen 5 --repo a/b",
  ];
  for (const c of writes) test(`not proved: ${c}`, () => expect(provesNoGhWrite(c)).toBe(false));
  const plain = [
    "gh api repos/a/b/issues/5",
    "gh api -X GET repos/a/b/issues -f per_page=5",
    "gh issue view 5 --repo a/b",
    "gh issue list --repo a/b --search close",
    "gh issue comment 5 --repo a/b --body hi",
    "gh pr view 7 --repo a/b",
  ];
  for (const c of plain) test(`proved: ${c}`, () => expect(provesNoGhWrite(c)).toBe(true));
  test("a close spelled in the text of a commit message or an echo stays as main read it (#4121 pins it refused)", () => {
    expect(provesNoGhWrite(`git commit -m '${CLOSE}'`)).toBe(false);
    expect(provesNoGhWrite(`echo '${CLOSE}'`)).toBe(false);
  });
});
