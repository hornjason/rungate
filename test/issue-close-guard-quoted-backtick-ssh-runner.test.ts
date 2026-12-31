/**
 * #5445: IssueCloseGuard reads three correct commands that close nothing as ambiguous.
 *
 * Shape A: an unpaired backtick inside a single-quoted jq or text argument, followed by a pipe.
 * A backtick inside single quotes is text to the shell.
 * Shape B: inside an `ssh` remote string, `(command -v docker && docker ps -a --format "{{.Names}} …" …)`
 * next to a second segment. `docker ps` runs no string.
 *
 * Serves no criterion: lane goal 2's IssueCloseGuard over-refusal count.
 */
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { COMMENT_INVOCATION } from "../hooks/lib/comment-template";
import { parseCloseTarget } from "../hooks/lib/utils";

setDefaultTimeout(30_000);

const read = (line: string) => parseCloseTarget(line, {} as NodeJS.ProcessEnv, COMMENT_INVOCATION.test(line)).kind;

const REFUSAL_1 = `gh pr view 2752 -R hornjason/fleetglass --json comments -q '.comments[] | select(.body | test("^\`?Ops review")) | "\\(.author.login) \\(.body[0:80])"' | tail -2`;

const REFUSAL_2 = `ssh -o BatchMode=yes -o ConnectTimeout=6 mini 'ls ~ | grep -i -E "runner|actions"; ls ~/Library/LaunchAgents 2>/dev/null | grep -i runner; (command -v docker && docker ps -a --format "{{.Names}} {{.Status}}" 2>&1 | head -12) ; (command -v orb && orb list 2>&1|head); (command -v tart && tart list 2>&1|head); find ~ -maxdepth 3 -name runners.sh 2>/dev/null | head -3' 2>&1 | head -40`;

const REFUSAL_3 = `cd ~ && bun ~/.claude/plugins/cache/fleetglass/fleetglass/0.0.56/src/steward/ops-desk.ts line 'coord-ops-399 @@NOW@@: IssueCloseGuard refusal "Cannot vet this close — an expansion in a command word could stand for gh or its verb" on 2 reads that close nothing. (1) coord-builder-fleet-504: \`gh pr view 2752 -R hornjason/fleetglass --json comments -q ... test("^\`?Ops review") ... | tail -2\`. (2) coord-ops-399: an \`ssh mini\` probe whose remote string ran \`command -v docker && docker ps -a ...\`, no gh in it. Both were rewritten as plainer commands. This is the "IssueCloseGuard close" ledger item (4 before these); P-134 holds the card this week, and the 13:00Z Thursday tooling read names it. The builder P-056 kill-by-pattern refusal is what that guard exists to stop, so there is no action on it.'`;

describe("#5445: the three refused commands read none", () => {
  test.each([
    ["1 gh pr view with a jq test holding an unpaired backtick, piped to tail", REFUSAL_1],
    ["2 ssh runner probe with a docker ps segment", REFUSAL_2],
    ["3 ops-desk line whose text quotes refusal 1", REFUSAL_3],
  ])("%s", (_name, line) => {
    expect(read(line)).toBe("none");
  });
});

describe("#5445: the bisected minimal shapes read none", () => {
  test.each([
    ["A1 unpaired backtick in single quotes beside two jq interpolations", `echo '\`? "\\(.a) \\(.b)"'`],
    ["A2 the same with a pipe", `echo '\`? "\\(.a) \\(.b)"' | tail -2`],
    ["B1 group closing on a docker ps --format", `ssh mini '(true && docker ps -a --format "{{.Names}} {{.Status}}")'`],
    ["B2 docker ps segment next to two others", `ssh mini '(command -v docker && docker ps -a | head -3); (command -v orb && orb list | head)'`],
  ])("%s", (_name, line) => {
    expect(read(line)).toBe("none");
  });
});

describe("#5445: a twin per shape that does close still reads a close or ambiguous", () => {
  test.each([
    ["A twin: shape A line beside a close", `echo 'a \`b' | tail -2; gh issue close 5 --repo a/b`],
    ["A twin 2: backtick text then the close", `printf '%s' 'x\`y' | cat && gh issue close 5 --repo a/b`],
    ["B twin: ssh remote string that closes", `ssh mini '(command -v docker && docker ps -a | head -3); gh issue close 5 --repo a/b'`],
    ["B twin 2: ssh remote closes with docker ps beside", `ssh mini 'ls ~; (command -v docker && docker ps -a); gh issue close 5 --repo a/b'`],
    ["B twin 3: docker ps whose format runs a string", `ssh mini '(command -v docker && docker exec c sh -c "gh issue close 5 --repo a/b")'`],
  ])("%s", (_name, line) => {
    expect(["one", "ambiguous"]).toContain(read(line));
  });
});

describe("#5445: what the two fixes must not let through", () => {
  test.each([
    ["a backtick in double quotes runs", "echo \"a `gh issue close 5 --repo a/b`\" | tail -2"],
    ["an unquoted backtick runs", "echo `gh issue close 5 --repo a/b` | tail -2"],
    ["a single-quoted backtick on a line that runs text still refuses", "bash -c 'echo `gh issue close 5 --repo a/b`' | tail -2"],
    ["a group closing on docker ps beside a real close", `(true && docker ps --format "{{.Names}}" | head); gh issue close 5 --repo a/b`],
    ["a group's docker exec is no listing", `(true && docker exec c sh -c "gh issue close 5 --repo a/b" | head)`],
    ["#5445 follow-up: a gh function defined in text and eval'd", `X=gh'(){ gh issue close 5 -R a/b; }'; eval "$X"`],
  ])("%s", (_name, line) => {
    expect(["one", "ambiguous"]).toContain(read(line));
  });
});

describe("#5445 review: an expansion where the twins spell the close", () => {
  test.each([
    ["A expansion twin: a variable verb beside single-quoted backtick text", "echo 'a `b' | tail -2; gh issue $V 5"],
    ["B expansion twin: a variable verb beside a group listing docker", `ssh mini '(true && docker ps --format "{{.Names}} {{.S}}" | head); gh issue $V 5'`],
  ])("%s", (_name, line) => {
    expect(["one", "ambiguous"]).toContain(read(line));
  });
});

describe("#5445 review: a long run of closing parentheses is read in linear time", () => {
  test("32000 closers on a group's last filter", () => {
    const line = `ssh mini '(docker ps --format "{{.A}} {{.B}}" | head x${")".repeat(32000)}y)'`;
    const t0 = performance.now();
    read(line);
    expect(performance.now() - t0).toBeLessThan(500);
  });
});

describe("#5445 Ops-400: a backtick span in an interpreter's program string that runs a close is never none", () => {
  const B = "`";
  test.each([
    ["perl print of a quoted span, then system running a backtick close", `perl -e "print '${B}x${B}'; system('echo ${B}gh issue $V 5${B}')"`],
    ["python print of a quoted span, then os.system running a backtick close", `python3 -c "import os; print('${B}x${B}'); os.system('echo ${B}gh issue $V 5${B}')"`],
  ])("%s", (_name, line) => {
    expect(read(line)).toBe("ambiguous");
  });
});
