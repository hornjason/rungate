/**
 * #5405: `lib/close-flow.ts` refuses by default and clears a line only when it provably runs no issue close. Each row is one rule.
 * The close words are assembled, so this file's text is no close.
 */
import { describe, expect, test } from "bun:test";
import { closeFlowRefusal } from "../lib/close-flow";
import { parseCloseTarget } from "../hooks/lib/utils";

const G = "g" + "h";
const C = "clo" + "se";
const reason = (cmd: string) => closeFlowRefusal(cmd, t => parseCloseTarget(t, {} as NodeJS.ProcessEnv, false) as never);

describe("rows the reader clears", () => {
  test.each([
    ["a print to a data file, a script that is not it", `echo hi > a.txt; bash run.sh`],
    ["a print read by tail", `echo hi > a.txt; tail -2 a.txt`],
    ["echo of words", `echo $(date) done`],
  ])("%s", (_n, cmd) => {
    expect(reason(cmd)).toBeNull();
  });
});

describe("rows the reader refuses", () => {
  test.each([
    ["a program writes a file the same program then runs", `bun gen.ts > /tmp/x.ts; bun /tmp/x.ts; echo $(date)`],
    ["a program writes a file the same program runs, spelled /tmp/./x.ts", `node gen.js > /tmp/x.js; node /tmp/./x.js; echo $(date)`],
    ["a written file run by bash", `printf '${G} issue ${C} 5' > r.sh; bash r.sh`],
    ["a print piped to a shell", `printf '${G} issue ${C} 5' | sh`],
    ["a stdin runner", `echo x | python3`],
    ["a script handed an expansion beside a write", `bash run.sh "$(cat x)" > x`],
    ["a script handed the file its own redirect writes", `bash run.sh x > x`],
    ["a gh alias", `gh alias import f; gh x`],
    ["the repo's issue-update tool", `bun x.ts issue-update --state closed --repo o/r --issue 5`],
    ["a gh clause with a non-literal word", `gh issue $V 5`],
    ["eval of a substitution", `eval "$(cat r.sh)"`],
    ["a wrapper flag that swallows the command word", `env -u ${G}`],
    ["a close inside a heredoc body a reader carries", `cat <<EOF\n$(${G} issue ${C} 5 -R a/b)\nEOF`],
    ["a close inside a herestring a reader carries", `cat <<< "$(${G} issue ${C} 5 -R a/b)"`],
    ["a close inside a redirect target", `cat < $(${G} issue ${C} 5 -R a/b)`],
    // Ops CHANGES a335afab, item 1: one file spelled two ways
    ["a heredoc file run as /tmp/./s", `cat > /tmp/s <<EOF\n${G} issue ${C} $(cat n)\nEOF\nbash /tmp/./s`],
    ["a heredoc file run after a cd", `cat > /tmp/s <<'EOF'\n${G} issue ${C} \${N:-5}\nEOF\ncd /tmp && bash s`],
    ["a heredoc file run as /tmp//s", `cat > /tmp/s <<EOF\nx $(date)\nEOF\nbash /tmp//s`],
    ["a heredoc file sourced as /tmp/./s", `cat > /tmp/s <<EOF\nx $(date)\nEOF\n. /tmp/./s`],
    ["a heredoc file run by chmod then ./", `cat > /tmp/s <<EOF\nx $(date)\nEOF\nchmod +x /tmp/s && /tmp/./s`],
    ["a heredoc file run after cd as ./s", `cat > /tmp/s <<EOF\nx $(date)\nEOF\ncd /tmp/x && bash ./s`],
    ["a home file run under its absolute path", `cat > ~/s.sh <<EOF\nx $(date)\nEOF\nbash /Users/me/s.sh`],
    ["a copied file run as /tmp/./s", `cp a /tmp/s\ncat > /tmp/t <<EOF\nx $(date)\nEOF\nbash /tmp/./s`],
    ["a tee file run as /tmp/./s", `cat <<EOF | tee /tmp/s\nx $(date)\nEOF\nbash /tmp/./s`],
    // item 2: a heredoc on gh's stdin
    ["a heredoc on gh's stdin", `gh api -X PATCH repos/o/r/issues/5 --input - <<EOF\n{"state":"closed","body":"at $(date)"}\nEOF`],
    // item 3: rg --pre runs its operand
    ["rg --pre runs a written file", `cat > /tmp/s <<EOF\nx $(date)\nEOF\nrg --pre /tmp/s x .`],
    ["rg --pre=file runs a written file", `cat > /tmp/s <<EOF\nx $(date)\nEOF\nrg --pre=/tmp/s x .`],
  ])("%s", (_n, cmd) => {
    expect(reason(cmd)).not.toBeNull();
  });
});

describe("the replay never prints a token (Ops CHANGES a335afab, item 4)", async () => {
  const { redactTokens } = await import("../scripts/close-guard-replay");
  test.each([
    ["ghp_" + "a".repeat(30)],
    ["github_pat_" + "A1".repeat(20)],
    ["xoxb-123456789012-abcdefghij"],
    ["sk-" + "q".repeat(30)],
    ["A".repeat(20) + "b".repeat(20) + "0123456789=="],
  ])("redacts %s", tok => {
    const out = redactTokens(`curl -H "Authorization: ${tok}" x`);
    expect(out).not.toContain(tok);
    expect(out).toContain("<redacted>");
  });
  test("leaves an ordinary command alone", () => {
    expect(redactTokens("echo hi > a.txt; bash run.sh")).toBe("echo hi > a.txt; bash run.sh");
  });
});
