/**
 * #4933: three lines that close nothing were refused as an unreadable close.
 *
 * 1. `t=$(( $(date -u +%s) )); sleep $t`: an arithmetic `$(( … ))` read as a command substitution.
 * 2. A jq write that names a variable `at` (a scheduling command, so a runner word) and rewrites a JSON file.
 * 3. `cat > r.md <<'EOF'` whose prose body quotes a guard finding's line, then `gh issue comment … --body-file r.md`.
 *
 * Each is read through `parseCloseTarget(line, {}, COMMENT_INVOCATION.test(line))`, the way the hook calls it (#4951: the
 * hook passes `true` only for a `gh issue comment N` line; a row read with `true` always hides what the hook refuses).
 * Known limit: a search whose pattern spells a close (`git grep`, `git log -S`/`-G`/`--grep`, a `grep` fed by a pipe) is still
 * refused, with or without `git -C`; `withoutSearches` reads it, not `idleReadLine`. The guard rows keep what a
 * wider reading would let through: a `$( )` inside arithmetic still runs, a runner word that is a value still runs,
 * and a heredoc that is piped to a shell or whose file the line runs is still read.
 */
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { COMMENT_INVOCATION } from "../hooks/lib/comment-template";
import { parseCloseTarget } from "../hooks/lib/utils";

setDefaultTimeout(60_000);

const read = (line: string) => parseCloseTarget(line, {} as NodeJS.ProcessEnv, COMMENT_INVOCATION.test(line));
const CLOSE = `gh issue ${["clos", "e"].join("")}`;

// The exact line Ops saw refused on 2026-12-19 (#4933), as the test fixture.
const JQ_LINE = `f=~/.rungate/friction-answers.json; now=$(date -u +%Y-%m-%dT%H:%M:%SZ); jq --arg at "$now" '."theme:arbiter lacks ruled-config reason" = {"answer":"no change, because the route the brief names worked: FindingArbiter refused fg-w368 COMMENT_INSTEAD, the worker listed the ruled config change under ## Follow-ups in PR #1988, and Ops filed it as hornjason/fleetglass#2000 two minutes later. A ruling-ordered issue is an Ops filing by design (the shepherd lists it for Ops, fleet item 147), and a fourth worker-side Cannot-be-a-comment reason would open the arbiter to every ruled change for a two-minute gain","at":$at}' "$f" > "$f.tmp.$$" && mv "$f.tmp.$$" "$f" && jq -r '."theme:arbiter lacks ruled-config reason".answer[0:80]' "$f"; jq length "$f"`;

const BODY = `Ruling: the ledger high's line is \`printf '${CLOSE} 5\\n' > /tmp/c; f() { case x in *) $(cat /tmp/c);; esac; }\``;
const WRITE = `cat > /tmp/r.md <<'EOF'\n${BODY}\nEOF`;

describe("#4933 line 1: an arithmetic expansion is not a command substitution", () => {
  test.each([
    ["a date read inside arithmetic", `t=$(( $(date -u +%s) )); sleep $t`],
    ["arithmetic with no substitution", `t=$(( 5 + 1 )); sleep $t`],
    ["arithmetic with an offset", `t=$(( $(date -u +%s) + 60 )); sleep 1`],
  ])("%s reads none", (_label, line) => {
    expect(read(line)).toEqual({ kind: "none" });
  });

  test.each([
    ["a printf substitution inside arithmetic, then run", `t=$(( $(printf '${CLOSE} 5') )); $t`],
    ["arithmetic assigned, then used as a close's number", `n=$(( 1 )); ${CLOSE} $n`],
    ["a close inside the substitution inside arithmetic", `t=$(( $(${CLOSE} 5 -R o/r) )); sleep 1`],
    ["a subshell in a substitution, not arithmetic", `t=$((echo 1); ${CLOSE} 5 -R o/r)`],
    ["a nested substitution two levels down", `t=$(( $(echo $(${CLOSE} 5 -R o/r)) )); sleep 1`],
  ])("%s stays ambiguous", (_label, line) => {
    expect(read(line).kind).toBe("ambiguous");
  });
});

describe("#4933 line 2: a jq variable named `at` is a name, not a runner", () => {
  test("the refused line reads none", () => {
    expect(read(JQ_LINE)).toEqual({ kind: "none" });
  });

  test.each([
    ["--arg", `now=$(date); jq --arg at "$now" '.t = $at' x > y && mv y x`],
    ["--argjson", `now=$(date); jq --argjson at "$now" '.t = $at' x > y && mv y x`],
    ["--rawfile", `now=$(date); jq --rawfile at "$now" '.t = $at' x > y && mv y x`],
  ])("%s with the name at reads none", (_label, line) => {
    expect(read(line)).toEqual({ kind: "none" });
  });

  test.each([    ["the name flag on a program that is not jq", `now=$(date); jqx --arg at "$now" '.t = $at' x > y && mv y x`],
  ])("%s stays ambiguous", (_label, line) => {
    expect(read(line).kind).toBe("ambiguous");
  });
});

describe("#4933 line 3: a quoted cat heredoc written to a data file is data", () => {
  test("the refused heredoc alone reads none", () => {
    expect(read(WRITE)).toEqual({ kind: "none" });
  });
  test("then handed to gh issue comment as the body file reads none", () => {
    expect(read(`${WRITE}\ngh issue comment 5 -R o/r --body-file /tmp/r.md`)).toEqual({ kind: "none" });
  });

  test.each([
    ["piped to a shell", `cat <<'EOF' | sh\n${BODY}\nEOF`],
    ["written to a script and run by bash", `cat > /tmp/x.sh <<'EOF'\n${CLOSE} 1 -R o/r\nEOF\nbash /tmp/x.sh`],
    ["a data file the line then runs", `cat > /tmp/x.md <<'EOF'\n${BODY}\nEOF\nbash /tmp/x.md`],
    ["a data file the line then sources", `cat > /tmp/x.md <<'EOF'\n${BODY}\nEOF\n. /tmp/x.md`],
    ["a data file the line then reads into a substitution", `cat > /tmp/x.md <<'EOF'\n${BODY}\nEOF\n$(cat /tmp/x.md)`],
    ["a body whose line is a close", `cat > /tmp/x.md <<'EOF'\n${CLOSE} 5 -R a/b\nEOF`],
    ["a file with no data extension", `cat > /tmp/x <<'EOF'\n${BODY}\nEOF`],
  ])("%s does not read none", (_label, line) => {
    expect(read(line).kind).not.toBe("none");
  });

  test("a script written then run reads what main reads: the close it holds is vetted", () => {
    expect(read(`cat > /tmp/x.sh <<'EOF'\n${CLOSE} 1 -R o/r\nEOF\nbash /tmp/x.sh`)).toEqual({ kind: "one", issue: "1", repo: "o/r" });
  });
  // Review round 1: a later command that reaches the file without spelling its name still reads the body, as on main.
  test.each([
    ["a glob names it", `cat > /tmp/r.md <<'EOF'\ntrue && ${CLOSE} 5 -R a/b\nEOF\nsh /tmp/r.m*`],
    ["a ? glob names it", `cat > /tmp/r.md <<'EOF'\nexec ${CLOSE} 5 -R a/b\nEOF\nsh /tmp/r.m?`],
    ["a loop over a glob", `cat > /tmp/r.md <<'EOF'\n(${CLOSE} 5 -R a/b)\nEOF\nfor f in /tmp/*.md; do . $f; done`],
    ["make --file", `cat > /tmp/M.md <<'EOF'\nall:\n\t@${CLOSE} 5 -R a/b\nEOF\nmake --file /tmp/M.md`],
    ["make --file=", `cat > /tmp/M.md <<'EOF'\nall:\n\t@${CLOSE} 5 -R a/b\nEOF\nmake --file=/tmp/M.md`],
    ["a path built from a variable", `cat > /tmp/r.md <<'EOF'\ntrue && ${CLOSE} 5 -R a/b\nEOF\ne=md; sh /tmp/r.$e`],
    ["a quote-split name", `cat > /tmp/r.md <<'EOF'\ntrue && ${CLOSE} 5 -R a/b\nEOF\nsh /tmp/r.m""d`],
    ["a backslash in the name", `cat > /tmp/r.md <<'EOF'\ntrue && ${CLOSE} 5 -R a/b\nEOF\nsh /tmp/r\\.md`],
    ["a brace-expanded name", `cat > notes.md <<'EOF'\necho hi; ${CLOSE} 5 -R a/b\nEOF\nsh {notes,x}.md`],
    ["a brace-expanded extension", `cat > /tmp/r.md <<'EOF'\ntrue && ${CLOSE} 5 -R a/b\nEOF\nsh /tmp/r.m{d,}`],
    ["two variables joined", `cat > notes.md <<'EOF'\necho hi; ${CLOSE} 5 -R a/b\nEOF\nA=notes; B=.md; sh $A$B`],
    ["find -exec",`cat > /tmp/r.md <<'EOF'\ntrue && ${CLOSE} 5 -R a/b\nEOF\nfind /tmp -name 'r.m*' -exec sh {} \\;`],
  ])("a body that holds a close is still read when %s", (_why, line) => {
    expect(read(line).kind).not.toBe("none");
  });
  test("a `$((` inside single quotes does not delete the real text up to a later `))`", () => {
    expect(read(`v='$(( '; ${CLOSE} 5 -R o/r; echo '))'`).kind).not.toBe("none");
  });
  test("a body line made of many assignments does not stall the reader", () => {
    const line = `cat > /tmp/r.md <<'EOF'\n${"a=b=c=d=e=f=g=h= ".repeat(14)}x\nEOF`;
    const t0 = performance.now();
    read(line);
    expect(performance.now() - t0).toBeLessThan(1000);
  });
  test("the printf body written to a script and run is refused", () => {
    expect(read(`cat > /tmp/x.sh <<'EOF'\nprintf '${CLOSE} 1'\nEOF\nbash /tmp/x.sh`).kind).toBe("ambiguous");
  });
});

describe("#4951: git options before the read subcommand", () => {
  const PAT = `| grep -c 'bun (c d)'`;
  test.each([
    ["line 1: git -C, show, a pipeline", `git -C /Users/jhorn/Projects/rungate show origin/main:.github/workflows/closing-references.yml | grep -n -E 'rungate@|bun (run )?scripts|bun lib' | head -6 | cut -c1-260`],
    ["line 2: git -C in a for loop", `for f in closing-references.yml ai-review-answered.yml; do echo "== $f"; git -C /Users/jhorn/Projects/rungate show origin/main:.github/workflows/$f | grep -n -E 'rungate@|bun (run )?scripts|bun lib' | head -6 | cut -c1-260; done`],
    ["line 3: the smallest line", `git -C /r show HEAD:README.md ${PAT}`],
    ["node (a b) pattern", `git -C /r show HEAD:README.md | grep -c 'node (a b)'`],
    ["--no-pager", `git --no-pager show HEAD:README.md ${PAT}`],
    ["-P", `git -P show HEAD:README.md ${PAT}`],
    ["two -C pairs", `git -C /r -C sub show HEAD:README.md ${PAT}`],
    ["-C with --no-pager", `git -C /r --no-pager log -1 ${PAT}`],
  ])("%s reads none, as its cd spelling does", (_label, line) => {
    expect(read(line)).toEqual({ kind: "none" });
  });

  test("the cd spelling of line 3 reads none (the reading to match)", () => {
    expect(read(`cd /r && git show HEAD:README.md ${PAT}`)).toEqual({ kind: "none" });
  });

  test.each([
    ["-c alias runs a close", `git -C /r -c alias.x='!${CLOSE} 5 -R o/r' x`],
    ["grep -O pager runs a shell", `git -C /r grep -O'sh -c "${CLOSE} 5 -R o/r"' foo`],
    ["--format holds a close piped to sh", `git -C /r log --format='${CLOSE} %s -R o/r' -1 | sh`],
    ["-c core.pager", `git -c core.pager='${CLOSE} 5 -R o/r' log`],
    ["-C dir by expansion", `git -C "$R" show origin/main:README.md | grep -c -E 'bun (run )?scripts'`],
    ["-C dir by bare expansion", `git -C $R show origin/main:README.md ${PAT}`],
    ["-C dir with an expansion inside it", `git -C /r/$d show origin/main:README.md ${PAT}`],
    ["--git-dir before the read", `git -C /r --git-dir=/x show HEAD:README.md ${PAT}`],
    ["--exec-path before the read", `git -C /r --exec-path=/x show HEAD:README.md ${PAT}`],
    ["-C with no dir and no subcommand", `git -C ${PAT}`],
    ["-C dir then a write subcommand", `git -C /r commit -m x ${PAT}`],
    ["-C dir then a quoted subcommand", `git -C /r 'show' HEAD:README.md ${PAT}`],
  ])("%s stays refused", (_label, line) => {
    expect(read(line).kind).toBe("ambiguous");
  });

  test("a close after a -C read is still vetted as the close it is", () => {
    expect(read(`git -C /r show HEAD:README.md; ${CLOSE} 5 -R o/r`)).toEqual({ kind: "one", issue: "5", repo: "o/r" });
  });
});

// Mutants: each fix is turned off in a scratch copy of hooks/lib/utils.ts and the matching rows must go red.
describe("#4933 mutants: each fix is what turns its line none", () => {
  const SRC = join(import.meta.dir, "..", "hooks", "lib", "utils.ts");
  const text = readFileSync(SRC, "utf8");
  const cases: { fix: string; swap: [string, string]; line: string; want?: string }[] = [
    { fix: "arithmetic is rewritten before the idle-assignment scan", swap: ["command = withoutArithmetic(command);", "void withoutArithmetic;"], line: `t=$(( 5 + 1 )); ${CLOSE} 5 -R o/r`, want: "one" },
    { fix: "a headCommands arithmetic body is read as commands", swap: ["const subs = depth <= 0 ? arithmeticSubstitutions(text) : null;", "const subs: string[] | null = null;"], line: `if true; then t=$(( $(date -u +%s) )); fi; sleep $t; echo closed` },
    { fix: "runsItsArguments steps over a jq name", swap: ["&& !isJqVariableName(words, i));", ");"], line: `now=$(date); jq --arg at "$now" '.t = $at' x; ${CLOSE} 5 -R o/r`, want: "one" },
    { fix: "commandMentionsClose steps over a jq name", swap: ["|| isJqVariableName(words, k)) continue;", ") continue;"], line: `now=$(date); jq --arg at "$now" '.t = $at' x > y && mv y x` },
    { fix: "a quoted cat heredoc to a data file is cut", swap: ["if (consumer && (dataFile ||", "if (consumer && (false ||"], line: WRITE },
  ];
  test.each(cases)("$fix", ({ swap, line, want = "none" }) => {
    expect(text.split(swap[0]).length).toBe(2);
    const dir = mkdtempSync(join(tmpdir(), "rungate-4933-"));
    try {
      mkdirSync(join(dir, "hooks", "lib"), { recursive: true });
      const target = join(dir, "hooks", "lib", "utils.ts");
      // Relative imports point at the real siblings, so the mutant fails by its reading and never by module resolution.
      const abs = (src: string) => src.replace(/from (["'])(\.{1,2}\/[^"']+)\1/g, (_m, q: string, rel: string) => `from ${q}${join(dirname(SRC), rel)}${q}`);
      writeFileSync(target, abs(text.replace(swap[0], swap[1])));
      const probe = join(dir, "probe.ts");
      writeFileSync(probe, `import { parseCloseTarget } from "./hooks/lib/utils.ts"; console.log(parseCloseTarget(${JSON.stringify(line)}, {}, true).kind);`);
      const real = spawnSync("bun", ["-e", `import { parseCloseTarget } from ${JSON.stringify(SRC)}; console.log(parseCloseTarget(${JSON.stringify(line)}, {}, true).kind);`], { encoding: "utf8" });
      const mutant = spawnSync("bun", [probe], { encoding: "utf8" });
      expect(real.stdout.trim()).toBe(want);
      expect(mutant.stdout.trim()).toBe("ambiguous");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
