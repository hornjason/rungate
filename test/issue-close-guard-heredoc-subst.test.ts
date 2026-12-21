/**
 * #5080: one substitution in an unquoted `cat` heredoc body must not make every prose line of the body read as a command.
 * In an unquoted heredoc the shell runs only the substitutions (`$(...)`, backticks); the rest of each body line is data
 * written to the file. `withoutDataHeredocs` keeps only those spans as text to read. Rows are literal lines read with
 * `parseCloseTarget`, so no network and no login. The words that make a line a close are assembled, so this file's own
 * text is no close.
 */
import { describe, expect, test } from "bun:test";
import { parseCloseTarget } from "../hooks/lib/utils";

const env = {} as unknown as NodeJS.ProcessEnv;
const kind = (c: string) => parseCloseTarget(c, env).kind;
const CLOSE = `gh issue ${["clos", "e"].join("")}`;
const H = "cat > ~/notes/NEXT.md <<EOF";
const heredoc = (body: string, head = H) => `${head}\n${body}\nEOF`;

describe("#5080: an unquoted cat heredoc body holding a substitution", () => {
  test.each([
    ["print word and runner word in prose beside a substitution", heredoc("- echo x | sh is refused\nat $(date -u +%H:%MZ)")],
    ["printf and bash in prose beside a substitution", heredoc("- printf the text | bash runs it\n$(date)")],
    ["a backtick substitution beside prose", heredoc("- echo x | sh is refused\nat `date`")],
  ])("none: %s", (_n, cmd) => {
    expect(kind(cmd)).toBe("none");
  });

  test.each([
    ["a quoted delimiter", heredoc("- echo x | sh is refused\nat $(date)", "cat > ~/notes/NEXT.md <<'EOF'")],
    ["a body naming readClosing", heredoc("readClosing is the reader, read at $(date -u +%H:%MZ)")],
    ["a short note", heredoc("notes at $(date -u +%H:%MZ)")],
  ])("stays none: %s", (_n, cmd) => {
    expect(kind(cmd)).toBe("none");
  });

  test("a body with no substitution keeps today's reading (out of this change's scope)", () => {
    expect(kind(heredoc("- echo x | sh is refused"))).toBe("ambiguous");
  });

  test("a substitution that itself runs built text still reads ambiguous", () => {
    expect(kind(heredoc(`notes at $(echo ${CLOSE} 5 | sh)`))).toBe("ambiguous");
  });

  test("a backtick substitution that runs built text still reads ambiguous", () => {
    expect(kind(heredoc(`notes at \`echo ${CLOSE} 5 | sh\``))).toBe("ambiguous");
  });

  test("a substitution spanning body lines is read whole", () => {
    expect(kind(heredoc(`notes at $(echo ${CLOSE} 5\n| sh)`))).toBe("ambiguous");
  });

  test("a close in the body's prose beside a substitution is still read (a later `bash f` may run it)", () => {
    const cmd = `cat > /tmp/x.sh <<EOF\n${CLOSE} 5 -R a/b\n# $(date)\nEOF\nbash /tmp/x.sh`;
    expect(kind(cmd)).not.toBe("none");
    expect(kind(cmd.replace("# $(date)", "# x"))).toBe("one");
  });

  test("an escaped substitution is data, not a substitution", () => {
    expect(kind(heredoc("- echo x | sh is refused \\$(date) and \\`date\\`\nat $(date)"))).toBe("none");
  });

  test.each([
    ["a variable holds each word of a close", `A=gh B=issue C=close; cat > f <<EOF\n$A $B $C 5 -R a/b\n# $(date)\nEOF\nbash f`],
    ["a substitution spells a word across the body", `cat > f <<EOF\n# $(basename g)h $(basename i)ssue $(basename c)lose 5\nEOF\nbash f`],
    ["a body line quote-splits the close", `cat > f <<EOF\ng""h i""ssue c""lose 5 -R a/b\n# $(date)\nEOF\nbash f`],
  ])("the body is kept whole when %s", (_n, cmd) => {
    expect(kind(cmd)).not.toBe("none");
  });

  // Review of #5080: a body spelled past every word filter must not read none when the line then runs the file it wrote.
  test.each([
    ["a brace sequence", "cat > f <<EOF\n{g..g}h {i..i}ssue {c..c}lose 5 -R a/b\n# $(date)\nEOF\nbash f"],
    ["a backslash-newline", `cat > f <<EOF\ng\\\nh i\\\nssue c\\\nlose 5 -R a/b\n# $(date)\nEOF\nbash f`],
    ["an encoded string piped to a shell", "cat > f <<EOF\necho Z2ggaXNzdWUgY2xvc2UgNQ== | base64 -d | sh\n# $(date)\nEOF\nbash f"],
    ["the file sourced", "cat > f <<EOF\n- echo x | sh is refused\n# $(date)\nEOF\n. f"],
    ["the file run by an interpreter", "cat > f.py <<EOF\n- echo x | sh is refused\n# $(date)\nEOF\npython3 f.py"],
    ["the file run after a pipe", "cat > f <<EOF\n- echo x | sh is refused\n# $(date)\nEOF\ncat f | sh"],
    ["a process substitution reads it", "cat > f <<EOF\n- echo x | sh is refused\n# $(date)\nEOF\nsh <(cat f)"],
    ["a split spelling of the runner", "cat > f <<EOF\n- echo x | sh is refused\n# $(date)\nEOF\nb\"a\"sh f"],
  ])("the body is kept whole when the line runs what it wrote: %s", (_n, cmd) => {
    expect(kind(cmd)).not.toBe("none");
  });

  // Review of #5080, round 1.
  test("an escaped-only substitution body has no span to keep: it reads as before", () => {
    expect(kind(heredoc("- echo x | sh is refused \\\$(date)"))).toBe("ambiguous");
  });

  test("a kept span that runs a shell keeps the body whole", () => {
    expect(kind(heredoc("- echo x | sh is refused\n\$(bash f)"))).toBe("ambiguous");
  });

  test("an inert command after the heredoc leaves the cut in force", () => {
    expect(kind(`T=x; ${heredoc("- echo x | sh is refused\nat $(date)")}\nls -l ~/notes && echo ok`)).toBe("none");
  });

  test("an unterminated substitution keeps the whole text", () => {
    expect(kind(heredoc("- echo x | sh is refused\nat $(date"))).toBe("ambiguous");
  });

  test.each([
    ["the delimiter is not the line's end", `cat <<EOF | sh\n- echo x | sh is refused\nat $(date)\nEOF`],
    ["the cat is opened inside a substitution", `x=$(cat <<EOF\n- echo x | sh is refused\nat $(date)\nEOF\n)`],
  ])("keeps the whole text when %s", (_n, cmd) => {
    expect(kind(cmd)).not.toBe("none");
  });
});
