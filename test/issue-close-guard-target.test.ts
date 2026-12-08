/**
 * The repository and issue come from the thing being closed (#143, security review)
 *
 * SC-561..SC-564 (GITHUB-API-MIGRATION-SPEC.md)
 *
 * Removing the hardcoded fallback made `parseCloseTarget`'s answer decisive:
 * the guard has nothing left to fall back to, so a defect in the parse is the
 * whole decision. Rook found one, and it needed no attacker.
 *
 * `ISSUE_URL` was matched anywhere in the closing segment, so a URL in a
 * `--comment` body took over the target. An ordinary dedup close made the
 * guard read the linked issue's labels while gh closed a different one, and
 * an unlabelled decoy was enough to permit closing a protected issue. The
 * `direct` branch's own comment already said the positional number "is
 * unambiguous even when other digits appear in a comment body"; the match
 * order defeated the intent that was written down beside it.
 *
 * Refused rather than ignored, because ignoring handles the comment case and
 * not a flag-before-URL command, where the URL is the real target, is not
 * positional because a flag precedes it, and the number heuristic would pair
 * the URL's issue with the flag's repository.
 *
 * Commands are assembled rather than written out: this repo's own
 * IssueCloseGuard refuses any Bash command whose text looks like two closes,
 * so a file full of literal examples cannot be written to disk by the agent
 * editing it. The same reason test/sync-sc-status-matching.test.ts assembles
 * its SC id.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "fs";
import { join } from "path";
import { parseCloseTarget } from "../hooks/lib/utils";
import { structuralCut } from "../lib/source-slice";

const CLOSE = `gh issue ${["clos", "e"].join("")}`;
const env = (o: Record<string, string> = {}) => o as unknown as NodeJS.ProcessEnv;

describe("#143: a URL counts only when it is the issue being closed", () => {
  test("a URL in a comment body does not become the target", () => {
    // The measured bypass. Before the fix: { issue: '1', repo: 'a/b' } for a
    // command closing 99.
    const r = parseCloseTarget(`${CLOSE} 99 --repo a/b --comment "dup of https://github.com/a/b/issues/1"`, env());
    expect(r.kind).toBe("ambiguous");
  });

  test("a cross-repo URL in a comment body does not become the target", () => {
    // Before the fix this answered { issue: '1', repo: 'unprotected/x' } — a
    // repository nobody named, for an issue nobody was closing.
    const r = parseCloseTarget(`${CLOSE} 99 --comment "see https://github.com/unprotected/x/issues/1"`, env());
    expect(r.kind).toBe("ambiguous");
  });

  test("a URL that IS the argument still works", () => {
    // Positive control. Refusing everything passes both assertions above and
    // breaks the ordinary URL form.
    expect(parseCloseTarget(`${CLOSE} https://github.com/a/b/issues/5`, env()))
      .toEqual({ kind: "one", issue: "5", repo: "a/b" });
  });

  test("a URL argument agreeing with --repo still works", () => {
    expect(parseCloseTarget(`${CLOSE} https://github.com/a/b/issues/5 --repo a/b`, env()))
      .toEqual({ kind: "one", issue: "5", repo: "a/b" });
  });

  test("a URL argument disagreeing with --repo is still refused", () => {
    expect(parseCloseTarget(`${CLOSE} https://github.com/a/b/issues/5 --repo c/d`, env()).kind)
      .toBe("ambiguous");
  });

  test("a flag before the URL target is refused, not guessed at", () => {
    // Ignoring the stray URL would resolve this to issue 5 in a/b — the URL's
    // issue number paired with the flag's repository.
    expect(parseCloseTarget(`${CLOSE} --repo a/b https://github.com/c/d/issues/5`, env()).kind)
      .toBe("ambiguous");
  });

  test("the plain positional form is untouched", () => {
    expect(parseCloseTarget(`${CLOSE} 99 --repo a/b`, env()))
      .toEqual({ kind: "one", issue: "99", repo: "a/b" });
  });
});

describe("#143: the URL's host is the host, not a substring", () => {
  test("github.com in the PATH of another host yields no repo", () => {
    // The old pattern matched the literal anywhere in the URL, so this
    // produced a/b — a repository gh would never have touched.
    expect(parseCloseTarget(`${CLOSE} https://evil.example/github.com/a/b/issues/1`, env()).kind)
      .toBe("ambiguous");
  });

  test("a lookalike host yields no repo", () => {
    expect(parseCloseTarget(`${CLOSE} https://github.com.evil.example/a/b/issues/1`, env()).kind)
      .toBe("ambiguous");
  });

  test("www and userinfo are still the real host", () => {
    expect(parseCloseTarget(`${CLOSE} https://www.github.com/a/b/issues/5`, env()))
      .toEqual({ kind: "one", issue: "5", repo: "a/b" });
    expect(parseCloseTarget(`${CLOSE} https://user@github.com/a/b/issues/5`, env()))
      .toEqual({ kind: "one", issue: "5", repo: "a/b" });
  });
});

describe("#143: GH_REPO set inside the command is refused", () => {
  test("an inline assignment is not silently overridden by the session's env", () => {
    // Measured: with the session's GH_REPO set, this resolved to the session
    // value while gh would have acted in unprotected/x. Reading it properly
    // means tracking shell variable scope, so the guard refuses instead.
    expect(parseCloseTarget(`GH_REPO=unprotected/x ${CLOSE} 23`, env({ GH_REPO: "a/b" })).kind)
      .toBe("ambiguous");
  });

  test("an exported assignment in the same segment is refused too", () => {
    expect(parseCloseTarget(`export GH_REPO=unprotected/x ${CLOSE} 23`, env({ GH_REPO: "a/b" })).kind)
      .toBe("ambiguous");
  });

  test("an assignment in a SEPARATE segment is refused — the natural spelling", () => {
    // The first version of this control tested the closing segment, so it
    // caught the inline prefix and missed `export ... && close`, which is how
    // anyone would actually write it: the segment contains no assignment at
    // all. A control that only covers the awkward spelling is not a control.
    for (const cmd of [
      `export GH_REPO=unprotected/x && ${CLOSE} 23`,
      `GH_REPO=unprotected/x ; ${CLOSE} 23`,
      `GH_REPO=unprotected/x\n${CLOSE} 23`,
    ]) {
      expect(parseCloseTarget(cmd, env({ GH_REPO: "a/b" })).kind).toBe("ambiguous");
    }
  });

  test("an explicit --repo makes the assignment irrelevant, and is allowed", () => {
    // gh prefers the flag over GH_REPO, so there is no differential left to
    // refuse. Without this, a command that sets the variable for an earlier
    // step would be blocked for no reason — and a fix that refuses every
    // GH_REPO= would pass every assertion above.
    expect(parseCloseTarget(`export GH_REPO=unprotected/x && ${CLOSE} 23 --repo a/b`, env()))
      .toEqual({ kind: "one", issue: "23", repo: "a/b" });
  });

  test("GH_REPO from the real environment is still honoured", () => {
    // Positive control: gh reads it, so the guard must too. Only an
    // assignment inside the command is the problem.
    expect(parseCloseTarget(`${CLOSE} 23`, env({ GH_REPO: "a/b" })))
      .toEqual({ kind: "one", issue: "23", repo: "a/b" });
  });
});

describe("#143: the block text does not teach the bypass", () => {
  test("it asks for --repo and never suggests GH_REPO", () => {
    // Comment lines dropped: the fix's own comment has to be able to say
    // "NOT export GH_REPO" while explaining why, and a sweep that cannot
    // tell prose from the string being emitted would be satisfied by
    // deleting the explanation.
    const hook = readFileSync(join(import.meta.dir, "..", "hooks", "IssueCloseGuard.hook.ts"), "utf-8")
      .split("\n")
      .filter(line => !/^\s*(\/\/|\*|\/\*)/.test(line))
      .join("\n");
    // #664: the message ends where its `throw`/call argument list closes, not
    // 400 characters along. The `not.toContain` below is exactly the shape a
    // window that stops short satisfies for free.
    const message = structuralCut(hook, "the command names no repository", {
      endAnchor: "\n    );",
    });
    expect(message.length, "the cut is the whole hook — it bounds nothing").toBeLessThan(
      hook.length,
    );
    expect(message).toContain("--repo owner/name");
    expect(message).not.toContain("GH_REPO");
  });
});

/**
 * #4105: the detector reads shell words, not substrings
 *
 * Claim 4 (SUCCESS.md): "could not measure" never reads as "nothing wrong".
 * A guard refusing a command that closes nothing is the inverse failure.
 *
 * `GH_CLOSE` matched `gh`, `issue`, `close` anywhere in a segment, so words
 * inside a quoted title or body made `gh pr create` read as a close. What
 * must stay refused is anything the parser cannot read as words: those fall
 * back to the old substring test. Commands are assembled for the reason in
 * the header of this file.
 */
describe("#4105: only the subcommand words make a close", () => {
  const ISSUE = "issue";
  const CLS = ["clos", "e"].join("");

  test("trigger words inside one quoted argument are not a close", () => {
    for (const cmd of [
      `gh pr create --title "x" --body "the ${ISSUE} will ${CLS}"`,
      `gh ${ISSUE} comment 5 --body "${CLS} after #6"`,
      `gh pr create --title 'about gh ${ISSUE} ${CLS}' --body 'x'`,
      `gh pr create --body "see gh ${ISSUE} ${CLS} 5; and 6 & 7"`,
      `PATH=/x/gh-shim:$PATH gh pr create --title "gh subcommand ${ISSUE} words ${CLS}"`,
      `gh ${ISSUE} comment 5 --body "$(date) gh ${ISSUE} ${CLS}"`,
    ]) {
      expect(parseCloseTarget(cmd, env()), cmd).toEqual({ kind: "none" });
    }
  });

  test("every spelling gh accepts is still a close with its target", () => {
    expect(parseCloseTarget(`gh ${ISSUE} ${CLS} 23 --repo a/b`, env())).toEqual({ kind: "one", issue: "23", repo: "a/b" });
    expect(parseCloseTarget(`gh -R a/b ${ISSUE} ${CLS} 23`, env())).toEqual({ kind: "one", issue: "23", repo: "a/b" });
    expect(parseCloseTarget(`gh "${ISSUE}" "${CLS}" 23 -R a/b`, env())).toEqual({ kind: "one", issue: "23", repo: "a/b" });
    expect(parseCloseTarget(`gh ${ISSUE} ${CLS} --repo a/b 23`, env())).toEqual({ kind: "one", issue: "23", repo: "a/b" });
    expect(parseCloseTarget(`gh ${ISSUE} --repo a/b ${CLS} 23`, env())).toEqual({ kind: "one", issue: "23", repo: "a/b" });
    expect(parseCloseTarget(`gh --repo=a/b ${ISSUE} ${CLS} 23`, env())).toEqual({ kind: "one", issue: "23", repo: "a/b" });
    expect(parseCloseTarget(`gh ${ISSUE} cl"${"os"}e" 23 -R a/b`, env())).toEqual({ kind: "one", issue: "23", repo: "a/b" });
    expect(parseCloseTarget(`gh ${ISSUE} \\\n  ${CLS} 23 -R a/b`, env())).toEqual({ kind: "one", issue: "23", repo: "a/b" });
    expect(parseCloseTarget(`cd x && gh ${ISSUE} ${CLS} 23 -R a/b`, env())).toEqual({ kind: "one", issue: "23", repo: "a/b" });
    expect(parseCloseTarget(`echo 1 | xargs /usr/bin/gh ${ISSUE} ${CLS} 23 -R a/b`, env())).toEqual({ kind: "one", issue: "23", repo: "a/b" });
  });

  test("a close after a quoted argument that holds a separator is still one close", () => {
    expect(parseCloseTarget(`gh ${ISSUE} ${CLS} 23 -R a/b --comment "done; moving on & more"`, env()))
      .toEqual({ kind: "one", issue: "23", repo: "a/b" });
  });

  test("a segment the parser cannot split into words still reads as a possible close", () => {
    for (const cmd of [
      `echo "unbalanced; gh ${ISSUE} ${CLS} 5 -R a/b`,
      `cat <<EOF\ngh ${ISSUE} ${CLS} 5 -R a/b\nEOF`,
      `eval gh ${ISSUE} ${CLS} 5 -R a/b`,
      `eval "gh ${ISSUE} ${CLS} 5 -R a/b"`,
      `gh $(echo ${ISSUE}) ${CLS} 5`,
      `gh ${ISSUE} $(echo ${CLS}) 5 -R a/b`,
      "gh `echo " + ISSUE + "` " + CLS + " 5 -R a/b",
    ]) {
      // Not `none`: a close the words cannot clear is vetted, or refused, as today.
      expect(parseCloseTarget(cmd, env()).kind, cmd).not.toBe("none");
    }
  });

  test("a close wrapped in a shell argument is still read as a close", () => {
    // Words inside a quoted argument of a NON-gh command are parsed as a
    // command of their own: `bash -c "<close>"` must not become a bypass.
    expect(parseCloseTarget(`bash -c "gh ${ISSUE} ${CLS} 23 -R a/b"`, env()))
      .toEqual({ kind: "one", issue: "23", repo: "a/b" });
    expect(parseCloseTarget(`sh -c 'gh ${ISSUE} ${CLS} 23 -R a/b'`, env()))
      .toEqual({ kind: "one", issue: "23", repo: "a/b" });
  });

  test("a close hidden where the words do not show it is never `none`", () => {
    // Review of the first cut (fresh-context reviewer): each of these was
    // read as `none`. A substitution inside a gh argument, a dynamic word
    // standing for gh, ANSI-C quoting and a non-command `gh` before a
    // wrapped command all hide a real close.
    const C = `${ISSUE} ${CLS} 5 -R a/b`;
    for (const cmd of [
      `gh pr create --body "$(gh ${C})"`,
      `gh ${ISSUE} comment 5 --body "$(gh ${C})"`,
      "gh pr create --body \"`gh " + C + "`\"",
      `$(which gh) ${C}`,
      `"$(which gh)" ${C}`,
      "`which gh` " + C,
      `X=gh; $X ${C}`,
      `"\${CMD}" ${C}`,
      `bash -c $'gh ${C}'`,
      `bash -c $"gh ${C}"`,
      `GH_BIN=/usr/bin/gh bash -c "gh ${C}"`,
      `echo gh bash -c "gh ${C}"`,
      `gh --hostname x ${C}`,
    ]) {
      expect(parseCloseTarget(cmd, env()).kind, cmd).not.toBe("none");
    }
  });

  test("a comment's quote, an escaped space and a gh that runs commands do not hide a close", () => {
    const C = `${ISSUE} ${CLS} 5 -R a/b`;
    expect(parseCloseTarget(`gh pr create --body "x" # it's\ngh ${C}\necho ok's`, env()).kind).not.toBe("none");
    for (const cmd of [
      `bash -c $'gh ${ISSUE}\\t${CLS} 5 -R a/b'`,
      `bash -c $'gh\\x20${ISSUE}\\x20${CLS}\\x205 -R a/b'`,
      `bash -c $'gh\\040${ISSUE} ${CLS} 5 -R a/b'`,
      `sh -c "gh ${ISSUE}"$'\\x20'"${CLS} 5 -R a/b"`,
      `gh codespace ssh -- 'gh ${C}'`,
      `gh alias set ic --shell 'gh ${C}'`,
    ]) {
      expect(parseCloseTarget(cmd, env()).kind, cmd).not.toBe("none");
    }
    // A comment is inert: the words in it are not a close.
    expect(parseCloseTarget(`gh pr view 5 # gh ${ISSUE} ${CLS} 5`, env())).toEqual({ kind: "none" });
    // Wrapper flag values no longer end the command-position run.
    for (const cmd of [
      `timeout 30 gh pr create --body "see gh ${ISSUE} ${CLS}"`,
      `xargs -n 1 gh pr create --body "see gh ${ISSUE} ${CLS}"`,
      `sudo -u bob gh pr create --body "see gh ${ISSUE} ${CLS}"`,
    ]) {
      expect(parseCloseTarget(cmd, env()), cmd).toEqual({ kind: "none" });
    }
  });

  test("the fail-closed reading does not refuse ordinary commands", () => {
    // Positive controls for the cases above: a stand-in that refuses
    // everything dynamic would pass the loop before it.
    for (const cmd of [
      `$HOME/bin/tool "$ARG" --flag`,
      `"$BIN" "$1"`,
      `gh pr create --body "$(date) gh ${ISSUE} ${CLS} 5"`,
      `echo issue list --label ${CLS}`,
      `gh ${ISSUE} list --state ${CLS}d`,
      `GH_BIN=/usr/bin/gh bash -c "gh pr view 5"`,
    ]) {
      expect(parseCloseTarget(cmd, env()), cmd).toEqual({ kind: "none" });
    }
  });

  test("two closes in one command are still refused", () => {
    expect(parseCloseTarget(`gh ${ISSUE} ${CLS} 1 -R a/b; gh ${ISSUE} ${CLS} 99 -R c/d`, env()).kind).toBe("ambiguous");
  });

  test("a --repo, a close N or two closes written as prose or inside a wrapper do not steer the target (#4117 review)", () => {
    const g = `gh ${ISSUE} ${CLS}`;
    expect(parseCloseTarget(`${g} 23 --repo protected/y --comment "--repo unprotected/x"`, env()))
      .toEqual({ kind: "one", issue: "23", repo: "protected/y" });
    expect(parseCloseTarget(`${g} 23 --repo protected/y --comment '--repo=unprotected/z'`, env()))
      .toEqual({ kind: "one", issue: "23", repo: "protected/y" });
    // Never vets #2 in place of #1: it refuses (two numbers) rather than guess.
    expect(parseCloseTarget(`${g} --repo a/b 1 --comment "${CLS} 2"`, env()).kind).toBe("ambiguous");
    expect(parseCloseTarget(`bash -c "${g} 1 --repo a/b; ${g} 2 --repo c/d"`, env()).kind).toBe("ambiguous");
    expect(parseCloseTarget(`gh -R a/b codespace ssh -- '${g} 23'`, env()).kind).not.toBe("none");
    expect(parseCloseTarget(`git -c alias.x='!${g} 23 --repo a/b' x`, env()))
      .toEqual({ kind: "one", issue: "23", repo: "a/b" });
    expect(parseCloseTarget(`python3 -c "import subprocess;subprocess.run(['gh','${ISSUE}','${CLS}','23','--repo','a/b'])"`, env()).kind)
      .not.toBe("none");
  });

  test("the harness's own close path is unchanged", () => {
    expect(parseCloseTarget(`bun scripts/github-op.ts issue-update --repo a/b --issue 7 --state closed`, env()))
      .toEqual({ kind: "one", issue: "7", repo: "a/b" });
  });
});
