/**
 * #4105: prose in a PR title/body or an issue comment is not a close.
 *
 * Narrow by decision (issue #4105, Decisions ruling): only the quoted --title/--body
 * value of `gh pr create` and `gh issue comment` is blanked; every other command is
 * read exactly as before. Most commands are assembled from CLOSE; the round-2 and round-4 spellings are literal on purpose, since their spelling is the point.
 */
import { describe, expect, test } from "bun:test";
import { blankProseArguments, parseCloseTarget } from "../hooks/lib/utils";

const CLOSE = `gh issue ${["clos", "e"].join("")}`;
const env = {} as unknown as NodeJS.ProcessEnv;
const kind = (c: string) => parseCloseTarget(c, env).kind;

describe("#4105: prose that names a close is not a close", () => {
  test.each([
    `gh pr create --title "fix: ${CLOSE} guard" --body "after this, ${CLOSE} 5 works"`,
    `gh pr create --title 'x' --body '${CLOSE} 5 --repo a/b'`,
    `gh issue comment 5 --body "${CLOSE} 6 later" --repo a/b`,
    `cd x && gh pr create -t "t" -b "the ${CLOSE} step"`,
    `gh pr create --body="${CLOSE} 5"`,
  ])("none: %s", cmd => {
    expect(kind(cmd)).toBe("none");
  });

  test("the blanking is what makes it none", () => {
    const cmd = `gh pr create --body "${CLOSE} 5"`;
    expect(blankProseArguments(cmd)).not.toContain("issue");
    expect(kind(cmd)).toBe("none");
  });
});

describe("#4105: everything else is read as on main", () => {
  test.each([
    // a real close after the prose command, in each separator shape
    `gh pr create --body "x" ; ${CLOSE} 5 --repo a/b`,
    `gh pr create --body "x" && ${CLOSE} 5 --repo a/b`,
    `${CLOSE} 5 --repo a/b && gh pr create --body "x"`,
    // an expansion inside the body keeps the whole command refused
    `gh pr create --body "$(${CLOSE} 5 --repo a/b)"`,
    `gh pr create --body "\`${CLOSE} 5 --repo a/b\`"`,
    // round 4: a quote opened before the invocation, a process substitution
    `echo "x; gh pr create --body 'y'" ; ${CLOSE} 5 --repo a/b`,
    `echo "a" "; gh pr create --body '" ; ${CLOSE} 5 --repo a/b ; echo "'"`,
    `cat <(gh pr create --body "x"; ${CLOSE} 5 --repo a/b)`,
    `echo $(true; gh pr create --body "x" ; ${CLOSE} 5 --repo a/b)`,
    // round 2's spellings, which main refuses and this change must not let through
    `bash -c "gh \${IFS}issue\${IFS}close 5 --repo p/x"`,
    `gh >/dev/null issue close 5 --repo protected/x`,
    `gh issue close 5 --repo good/y -c--repo=evil/x`,
    `bash -c "gh issue close --repo a/b --comment 'close 9' 5"`,
    `sh -c 'gh\${IFS}issue\${IFS}close\${IFS}5'`,
    `bash -c "gh issue close 5 --repo a/b --comment '--repo c/d'"`,
  ])("still not none: %s", cmd => {
    // The claim is "read as on main": the pre-pass leaves a command it must not touch
    // byte-identical, so main's own parse decides it, wrong target and all.
    const blanked = blankProseArguments(cmd);
    if (cmd.includes("pr create")) expect(blanked).toContain("issue close");
    else expect(blanked).toBe(cmd);
    expect(kind(cmd)).not.toBe("none");
  });

  test("a close outside the prose argument is vetted against its own target", () => {
    const t = parseCloseTarget(`gh pr create --body "x" ; ${CLOSE} 7 --repo a/b`, env);
    expect(t).toEqual({ kind: "one", issue: "7", repo: "a/b" } as typeof t);
  });

  test("other commands are untouched", () => {
    const cmd = `git commit -m "docs: ${CLOSE} guard"`;
    expect(blankProseArguments(cmd)).toBe(cmd);
  });
});

describe("#4105 finding 6: a comment or heredoc before the invocation blanks nothing", () => {
  test.each([
    // an apostrophe in a comment is not an open quote, so the blanked span is executed code
    `# it's\ngh pr create --title "x\n${CLOSE} 5 --repo a/b\n"`,
    `echo hi # don't\ngh issue comment 5 --body "a\n${CLOSE} 5 --repo a/b\n"`,
    // a heredoc body can hold an unpaired quote and anything after it is run
    `gh pr create # it's\n--body "x\n${CLOSE} 5 --repo a/b\n"`,
    `gh pr create --title t # c --body "x\n${CLOSE} 5 --repo a/b\n"`,
    `echo "$(echo \"x\" ; gh pr create --body \"y\")" ; gh pr create --body "${CLOSE} 5 --repo a/b"`,
    `echo "$(gh pr create --body \"x"
${CLOSE} 5 --repo a/b
")"`,
    `cat <<'EOF'\nit's\nEOF\ngh pr create --body "x\n${CLOSE} 5 --repo a/b\n"`,
    `cat <<EOF\n$(echo)\nEOF\ngh pr create --body "${CLOSE} 5"`,
  ])("not none: %s", cmd => {
    expect(blankProseArguments(cmd)).toBe(cmd);
    expect(kind(cmd)).not.toBe("none");
  });
});

describe("#4593: a cat heredoc that nothing can run is data", () => {
  test.each([
    `cat <<'EOF'\n${CLOSE} 5\nEOF`,
    `cat <<'EOF'\n${CLOSE} 5\nEOF\n`,
    `  cat <<"TAG"\nsee ${CLOSE} 5 --repo a/b\nmore text\nTAG\n\n`,
    `cat <<'EOF'\nit's $(${CLOSE} 5) and \`x\`\nEOF`,
    `cat <<'EOF'\n${CLOSE} 5\nEOF extra\nEOF`,
    `cat <<'E_1'\n\nE_1`,
  ])("none: %s", cmd => {
    expect(kind(cmd)).toBe("none");
  });

  test("the body is what carries the close: the same text outside a heredoc is refused", () => {
    expect(kind(`echo\n${CLOSE} 5\n`)).not.toBe("none");
    expect(kind(`cat <<'EOF'\nEOF\n${CLOSE} 5\nEOF`)).not.toBe("none");
  });
});

describe("#4105 (heredoc pass split to #4593): any other cat heredoc is not read as data", () => {
  test.each([
    `cat > /tmp/x.md <<'EOF'\n${CLOSE} 5 --repo a/b\nEOF`,
    `cat >> /tmp/x.md <<'EOF'\n${CLOSE} 5 --repo a/b\nEOF`,
    `cat <<'EOF' > s.sh\n${CLOSE} 5 --repo a/b\nEOF`,
    `cat <<'EOF'\nx\nEOF\n${CLOSE} 5 --repo a/b`,
    `cat <<'EOF'\n${CLOSE} 5 --repo a/b\n`,
    `cat <<'EOF' extra\n${CLOSE} 5 --repo a/b\nEOF`,
    `cat <<'EOF'\n${CLOSE} 5 --repo a/b\nEOF ; ${CLOSE} 6 --repo a/b`,
    `cat <<-'EOF'\n\t${CLOSE} 5 --repo a/b\n\tEOF`,
    `cat <<-'EOF'\n${CLOSE} 5 --repo a/b\nEOF`,
    `cat <<EOF\n${CLOSE} 5 --repo a/b\nEOF`,
    `cat > f <<'EOF'\nx\nEOF\n${CLOSE} 5 --repo a/b`,
    `cat > f <<EOF\n${CLOSE} 5 --repo a/b\nEOF`,
    `cat <<-'EOF'\n\tx\n\tEOF\n${CLOSE} 5 --repo a/b\nEOF`,
    `bash <<'EOF'\n${CLOSE} 5 --repo a/b\nEOF`,
    `cat <<'EOF' | bash\n${CLOSE} 5 --repo a/b\nEOF`,
  ])("not none: %s", cmd => {
    expect(kind(cmd)).not.toBe("none");
  });
});
