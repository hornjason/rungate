/**
 * #5088: a backtick pair holding `${a ?? ""}` inside single quotes is text to
 * IssueCloseGuard, as `${a}` and a plain backtick pair already are (#5062). A line
 * that closes nothing reads `none`; a runner (`bash -c`, `perl -e`, `python3 -c`)
 * that runs its quoted text keeps the #5062 rule and still refuses a built close.
 *
 * Serves no criterion: it changes which lines one hook refuses.
 */
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { parseCloseTarget } from "../hooks/lib/utils";

setDefaultTimeout(30_000);

const read = (line: string) => parseCloseTarget(line, {} as NodeJS.ProcessEnv).kind;

describe("#5088: a single-quoted backtick pair holding ${...} with ?? and \"\" is text, so a line that closes nothing reads none", () => {
  test.each([
    "sed -i '' 's|P = `${a ?? \"\"}`;|Q|' test/x.ts",
    "echo '`${a ?? \"\"}`'",
    "echo '${a ?? \"\"}'",
    "xargs ${a ?? \"x\"}",
    "echo '`a ?? b`'",
    "sed -i '' 's|P = `${a \"\"}`;|Q|' test/x.ts",
    "sed -i '' 's|P = `${a ?? \"\"}`;|Q|' test/x.ts; perl -e 'print 1'",
    "sed -i '' 's|P = `b`;|Q|' test/x.ts; perl -e 'print 1'",
    "sed -i '' 's|process.env.PATH = `${bin}:${was.PATH ?? \"\"}`;|Q|' test/x.ts; python3 -c 'print(1)'; bun test test/x.test.ts; git checkout -- test/x.ts",
  ])("%s", line => {
    expect(read(line)).toBe("none");
  });
});

describe("#5088: a runner of quoted text still reads a single-quoted backtick as one the shell runs (#5062)", () => {
  test.each([
    "bash -c 'gh issue close `echo 5`'",
    "perl -e 'system(\"gh issue close `echo 5`\")'",
    "python3 -c 'import os; os.system(\"gh issue close ${n} -R a/b\")'",
    "bash -c 'gh issue close `${a ?? \"\"}` -R a/b'",
    "bash -c 'gh issue close ${a ?? \"x\"}'",
    "echo \"gh issue close 5\" | xargs ${a ?? \"sh\"} -c",
  ])("%s", line => {
    expect(read(line)).toBe("ambiguous");
  });
});

describe("#5088: a real substitution or a close beside the quoted template still refuses", () => {
  test.each([
    "echo \"`gh issue close 5`\"; echo '`${a ?? \"\"}`'",
    "echo '`${a ?? \"\"}`'; `gh issue close 5`",
    "echo '`${a ?? \"\"}`'; gh issue close $V",
    "echo '`${a ?? \"\"}`'; $G issue close 5 -R a/b",
    // The quote step in the tokenizer must not swallow an expansion or a brace that a quote pair holds.
    "echo ${a ?? \"$(gh issue close 5)\"}",
    "echo ${a ?? \"`gh issue close 5`\"}",
    "echo ${a ?? \"$(g''h issue close 5)\"}",
    "echo ${a ?? \"`g''h issue close 5`\"}",
    "echo ${a ?? \"}\"}; gh issue close $V",
    "echo ${a ?? '}'}; $G issue close 5 -R a/b",
    // A quote-split close inside the span stays ambiguous under a wrapper head.
    "env ${a:-\"g\"\"h\" issue close 5}",
    "sudo ${a:-g\"h\" issue close 5}",
    "nohup ${a:-gh issue \"clo\"\"se\" 5}",
  ])("%s", line => {
    expect(read(line)).toBe("ambiguous");
  });
});
