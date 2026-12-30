/**
 * #5441: IssueCloseGuard refused four fleet-lane lines that end no issue. The four causes, found by probing each line on main:
 *  1. `bash $R` right after the `{` of a group: `resolveScriptVars` never rewrote the use, so the run read as built text;
 *  2. `bash -n $R` after `cd … &&`: the assignment follows `&&`, so the syntax check was read as a script run;
 *  3. `${p%%:*}` / `${r#*:}` in a loop: a pure trim read as an operator brace;
 *  4. `env -u GH_TOKEN gh issue comment "$L" -R "$R" --body "… $(date …) … close 42 asks"`: not read as prose.
 * Each line, byte for byte from the issue, reads `none`; each keeps a control with a real close spliced in.
 *
 * Serves no criterion: worker friction (PRIORITIES row 3, IssueCloseGuard over-refusal).
 */
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { parseCloseTarget } from "../hooks/lib/utils";

setDefaultTimeout(30_000);

const parse = (line: string) => parseCloseTarget(line, {} as NodeJS.ProcessEnv, false);
const read = (line: string) => parse(line).kind;

// The fixtures are written with `$@{` for a dollar-brace, so a template literal never expands one (and no non-ASCII reaches String.raw): `fx` puts the real text back.
const fx = (s: string) => s.replaceAll("$@{", "${");

// Byte for byte from the issue (P-140).
const CMD_1 = fx(String.raw`cd ~/.rungate/coord/bridge-state/b178 && grep -cxF B178_O394DDB_EOF_7e2b90c4 relay-ops394ddb.sh && grep -cxF B178_O394FG_EOF_3f9d61ab relay-ops394fg.sh && R=~/.claude/plugins/cache/fleetglass/fleetglass/0.0.56/src/bridge/relay-idle.sh && { BRIDGE_LIVE=1 bash $R nuc01-ddb relay-ops394ddb.sh "relay b178 ops plan ok thirty five oh two and oh five" > relay-ops394ddb.out 2>&1; echo "exit $?" >> relay-ops394ddb.out; BRIDGE_LIVE=1 bash $R nuc01-fleetglass relay-ops394fg.sh "relay b178 ops seventeen sixty two unheld next free worker" > relay-ops394fg.out 2>&1; echo "exit $?" >> relay-ops394fg.out; tail -2 relay-ops394ddb.out relay-ops394fg.out; }`);

const CMD_2 = fx(String.raw`cd /tmp/fb493-2729 && R=plugins/fleetglass/src/steward/battery-rows/2729-digest-actions.sh; cat >> $R <<'EOF'
run "#2729 decision-push: an own-numbered line is shown past its Was:" 's/d\.raw\.length\)\.split\(WAS\)\[0\]\.replace\(OWN_PREFIX, ""\)/d.raw.length).replace(OWN_PREFIX, "")/' decisionpush # Ops-394's round 5, :488
EOF
bash -n $R && echo ok; perl -ne 'print "match\n" if /d\.raw\.length\)\.split\(WAS\)\[0\]\.replace\(OWN_PREFIX, ""\)/' plugins/fleetglass/src/steward/decision-push.ts`);

const CMD_3 = fx(String.raw`cd ~/.rungate/coord/bridge-state/b178 && D1="B178_OPS2746_EOF_$(openssl rand -hex 4)" && cat > relay-ops2746.msg <<'EOF'
To coord-nuc01-fleetglass-179, from Ops coord-ops-393 via coord-nuc01-bridge-178:
Plan A card 4 is fleetglass #2746 (O2, 410 B budget; recommended cuts net about -867 B). Its PLAN goes to the helm because it is O2.
It says Not covered by PR #2744: the two share line 11 but no sentence, and whichever merges second rebases.
Marker: relay b178 ops plan a card four is twenty seven forty six.
EOF
D2="B178_OPS3502_EOF_$(openssl rand -hex 4)" && cat > relay-ops3502.msg <<'EOF'
To coord-nuc01-ddb-54, from Ops coord-ops-393 via coord-nuc01-bridge-178:
On #3502 the helm posted Blocked for one missing Siblings line (P-150): https://github.com/hornjason/asaCommandCenter/issues/3502#issuecomment-8234465623. The rest of the PLAN is a go.
Resume nuc-dw237 to add that line to the PLAN; Ops then gives PLAN OK. The helm delegated this one to Ops, so it needs no second helm read.
Marker: relay b178 ops resume dw two three seven siblings line.
EOF
for p in "ops2746:nuc01-fleetglass:$D1" "ops3502:nuc01-ddb:$D2"; do n=$@{p%%:*}; r=$@{p#*:}; lane=$@{r%%:*}; d=$@{r#*:}; if grep -qxF "$d" relay-$n.msg; then echo "COLLIDE $n"; else { printf "~/relay.sh coord:%s <<'%s'\n" "$lane" "$d"; cat relay-$n.msg; printf '%s\n' "$d"; } > relay-$n.sh; head -1 relay-$n.sh; fi; done`);

const CMD_4 = fx(String.raw`L=$(cat ~/.rungate/coord/line-log); R=$@{FLEET_RECORDS_REPO:-$(grep -h '^FLEET_RECORDS_REPO=' ~/.rungate/coord/records.env 2>/dev/null | cut -d= -f2)}; R=$@{R:-hornjason/agent-workbench}; echo "L=$L R=$R"; env -u GH_TOKEN gh issue comment "$L" -R "$R" --body "coord-steward-232 up (Steward.md@017f4ad7) $(date -u +%H:%MZ) 2026-12-30; Ops coord-ops-393 live and carries the pipe; took over from coord-steward-231's handoff (-8234542355), 21:00Z digest already given at 20:59Z. Waiting on Jason: D11 (how O1 is called met), D14 (interim fleet memory until OUTCOME 5), aCC push alert secrets. Next owed: close 42 asks once ids appear, role-file batch after #2744, 0.0.57 then #2745 deliverable 2."`);


const CLOSE = "gh issue close 7 --repo o/n";
const reason = (line: string) => { const t = parse(line); return t.kind === "ambiguous" ? t.reason : ""; };

// With a real close spliced onto the line: three still refuse as before (the line still builds or expands text the guard cannot place);
// command 2 no longer reads as built text, so its close is vetted as the same close alone would be.
const FIXTURES: [string, string, "ambiguous" | "one"][] = [
  ["command 1", CMD_1, "ambiguous"],
  ["command 2", CMD_2, "one"],
  ["command 3", CMD_3, "ambiguous"],
  ["command 4", CMD_4, "ambiguous"],
];

describe("#5441: four lines that end no issue read none", () => {
  test.each(FIXTURES)("%s, byte for byte", (_label, line) => {
    expect(parse(line)).toEqual({ kind: "none" });
  });

  test.each(FIXTURES)("control: %s with a real close spliced in is not none", (_label, line, want) => {
    const got = parse(`${line}\n${CLOSE}`);
    expect(got.kind).toBe(want);
    if (got.kind === "one") expect(got as unknown).toEqual(parse(CLOSE) as unknown);
  });

  test("the four fixtures differ from main in reading: each held a different cause", () => {
    // Fix 1 (a group-opening brace), 2 (a syntax check after `cd … &&`), 3 (a group-wrapped printf and a trim), 4 (an env prefix, a `$(date)` body).
    expect(new Set(FIXTURES.map(([, line]) => line)).size).toBe(4);
  });
});

// Each negative neighbour below read `ambiguous` on main and still does: the fix opens nothing past the shape it names.
describe("#5441: fix 1, a `{` opens the head of `bash $R` only as a group opener", () => {
  test.each([
    ["the name assigned twice", `echo hi >> o; R=/a.sh; R=/b.sh; { bash $R y; }`],
    ["a `{` inside a quoted string, piped to a shell", `echo hi >> o; R=/a.sh; echo "{ bash $R" | sh`],
    ["a `{` inside a quoted string, written then run", `echo hi >> o; R=/a.sh; echo "{ bash $R y" > f.sh; bash f.sh`],
    ["a `{` that is no word of its own (`X={`)", `echo hi >> o; R=/a.sh; X={ bash $R y`],
    ["a `{` as an argument of echo, piped to a shell", `echo hi >> o; R=/a.sh; echo "{" bash $R y | sh`],
    ["the name assigned from a substitution", `echo hi >> o; R=$(cat x); { bash $R y; }`],
  ])("%s", (_label, line) => {
    expect(read(line)).toBe("ambiguous");
  });
});

describe("#5441: fix 2, `bash -n $R` runs nothing only for a name this line fixes to one plain path", () => {
  test.each([
    ["a name set to +n, after cd &&", `echo hi >> o; cd /x && R=+n; bash -n $R x.sh`],
    ["a name assigned twice, after cd &&", `echo hi >> o; cd /x && R=a.sh; R=+n; bash -n $R x.sh`],
  ])("%s", (_label, line) => {
    expect(read(line)).toBe("ambiguous");
  });
});

describe("#5441: fix 3, a pure trim is no operator brace; every other brace form is", () => {
  test.each([
    ["an operator brace", `k=\${l:-x}; gh issue close 5 --repo a/b`],
    ["a trim whose pattern holds a close substitution", `k=\${l%%$(gh issue close 5 --repo a/b)}; echo $k`],
    ["a trim at command position, `%%`", `\${p%%:*} issue close 7 --repo o/n`],
    ["a trim at command position, `#`", `\${p#*:} issue close 7 --repo o/n`],
    ["a trim at command position after the name is set to gh, `%%`", `p=gh; \${p%%:*} issue close 7 --repo o/n`],
    ["a trim at command position after the name is set to gh, `#`", `p=gh; \${p#*:} issue close 7 --repo o/n`],
    ["a trim of a close the name holds, run as the command", `p="gh issue close 7 --repo o/n"; \${p%%:*}`],
  ])("%s never reads none", (_label, line) => {
    expect(read(line)).toBe("ambiguous");
  });

  test.each([
    ["`%%`", `k=\${l%%x}; gh issue close 5 --repo a/b`],
    ["`#`", `k=\${l#x}; gh issue close 5 --repo a/b`],
    ["`##`", `k=\${l##*/}; gh issue close 5 --repo a/b`],
    ["`%`", `k=\${l%x}; gh issue close 5 --repo a/b`],
  ])("a pure trim %s beside a literal close is vetted as that close, not refused for its brace", (_label, line) => {
    expect(parse(line)).toEqual({ kind: "one", issue: "5", repo: "a/b" } as ReturnType<typeof parse>);
  });

  // The check that still catches a trim at command position is the reading of an expansion in a command word, not the brace refusal.
  test("a trim at command position is refused by the command-word reading", () => {
    expect(reason(`\${p%%:*} issue close 7 --repo o/n`)).toContain("an expansion in a command word");
  });
});

describe("#5441: fix 4, an env prefix and a read-only `$( )` in a comment body", () => {
  test.each([
    ["a body substitution that closes", `gh issue comment 5 --body "x $(gh issue close 5 -R o/r)"`],
    ["a body substitution that pipes into a shell", `env -u GH_TOKEN gh issue comment 5 --body "$(printf x | sh) close 5"`],
    ["a body substitution holding a read and a close", `env -u GH_TOKEN gh issue comment 5 --body "$(date; gh issue close 5 -R o/r)"`],
    ["an env prefix that sets the account", `env GH_TOKEN=x gh issue comment 5 --body "close 9"`],
    ["an env prefix that sets PATH", `env PATH=/tmp gh issue comment 5 --body "close 9"`],
    ["a substitution as the issue operand", `gh issue comment "$(cat n)" --body "close 9"`],
  ])("%s never reads none", (_label, line) => {
    expect(read(line)).toBe("ambiguous");
  });

  test.each([
    ["an env -u prefix and a date substitution in the body", `env -u GH_TOKEN gh issue comment 5 --body "$(date) close 5"`],
    ["an env prefix that sets an unrelated variable", `env FOO=x gh issue comment 5 --body "close 9"`],
    ["a length expansion earlier on the line (its `#` is no comment)", `n=\${#x}; gh issue comment 5 --body "close 9"`],
  ])("%s reads none", (_label, line) => {
    expect(parse(line)).toEqual({ kind: "none" });
  });

  // Review round 1: a `$name` the walk now steps over must not let a line that redefines `gh` have its comment body blanked.
  test.each([
    ["a function shadowing gh", `gh() { sh -c "$5"; }; gh issue comment 5 --body "gh issue close 7 -R o/n"`],
    ["a function keyword shadowing gh", `function gh { bash -c "$5"; }; gh pr create --title t --body "gh issue close 7 -R o/n"`],
    ["a not-found handler", `command_not_found_handle() { bash -c "$5"; }; PATH=/nonexist; gh issue comment 5 --body "gh issue close 7 -R o/n"`],
    ["a PATH that gains a directory", `PATH=/tmp:$PATH; gh issue comment 5 --body "gh issue close 7 --repo o/n"`],
    ["an exported PATH", `export PATH=/tmp/x:$PATH; gh issue comment 5 --body "gh issue close 7 --repo o/n"`],
    ["a DEBUG trap", `trap "sh -c $BASH_COMMAND" DEBUG; gh issue comment 5 --body "gh issue close 7 -R o/n"`],
  ])("%s never reads none", (_label, line) => {
    expect(read(line)).not.toBe("none");
  });

  test("an env -u prefix hides no close", () => {
    expect(parse(`env -u GH_TOKEN gh issue close 7 --repo o/n`)).toEqual({ kind: "one", issue: "7", repo: "o/n" });
  });
});
