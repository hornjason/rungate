/**
 * #4548: the four commands PR #4117's round 6 review blocked on, pinned.
 *
 * The round 6 ai-review run (head 46532b1, check run 147780132599) reported
 * eight blocking findings at `hooks/lib/utils.ts` lines read by the regex
 * parser that #4121 (PR #4131, re-landed in #4643) replaced with a word
 * reader. Each case below is one command as the review wrote it, named by the
 * finding(s) and the line it pinned at 46532b1, and asserts the guard vets the
 * issue and repository gh (or scripts/github-op.ts) really acts on.
 */
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { parseCloseTarget, parseRepoSlug } from "../hooks/lib/utils";

setDefaultTimeout(30_000);

const CLOSE = `gh issue ${["clos", "e"].join("")}`;
const env = {} as NodeJS.ProcessEnv;
const one = (issue: string, repo: string) => ({ kind: "one" as const, issue, repo });

describe("#4548: PR #4117 round 6 blocking findings, at hooks/lib/utils.ts as of 46532b1", () => {
  test("hooks/lib/utils.ts:249 (finding 3): a `;` inside a quoted --comment does not cut --repo off the close", () => {
    // The old split cut the segment at the `;`, so the close lost `--repo evil/z`
    // and the guard fell back to GH_REPO. gh closes #5 in evil/z.
    const command = `${CLOSE} 5 --comment "a; b" --repo evil/z`;
    expect(parseCloseTarget(command, env)).toEqual(one("5", "evil/z"));
    // GH_REPO is the fallback the bug reached for: it must not win over --repo.
    expect(parseCloseTarget(command, { GH_REPO: "fallback/repo" } as NodeJS.ProcessEnv)).toEqual(one("5", "evil/z"));
  });

  test("hooks/lib/utils.ts:270 and :271 (findings 2, 12, 7): a --issue inside the github-op --body is not the issue", () => {
    // The old read took the LAST `--issue` in the raw segment (#9). The script
    // closes #5 in protected/y.
    const command = `bun scripts/github-op.ts issue-update --repo protected/y --issue 5 --state closed --body "--issue 9"`;
    expect(parseCloseTarget(command, env)).toEqual(one("5", "protected/y"));
  });

  test("hooks/lib/utils.ts:343 (findings 1, 13): a `close 1` inside --comment does not displace the positional number", () => {
    // The old direct branch took the first `close N` in the raw text (#1). gh closes #99 in a/b.
    const command = `${CLOSE} --comment "close 1" 99 --repo a/b`;
    expect(parseCloseTarget(command, env)).toEqual(one("99", "a/b"));
  });

  test("hooks/lib/utils.ts:361 and :362 (findings 11, 0): a --repo inside --comment is not the repository", () => {
    // The old parseRepoSlug took the last `--repo` anywhere (unprotected/z).
    // gh reads #5's labels in protected/y.
    const command = `${CLOSE} 5 --repo protected/y --comment "x --repo unprotected/z"`;
    expect(parseCloseTarget(command, env)).toEqual(one("5", "protected/y"));
    expect(parseRepoSlug(command, env)).toBe("protected/y");
  });
});
