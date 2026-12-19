/**
 * #2713: an agent's `gh issue edit` that writes a payload issue's board
 * fields is refused before it runs.
 *
 * The second hand-edit run behind #1722 ended on an agent's body edit to a
 * Convergence-family issue, where a comment would have done. This is a speed
 * bump, like `IssueCloseGuard`'s close check (#144): a command spelled
 * another way gets past it, and the control stays `scripts/hand-edits.ts`,
 * which reads the outcome. A bypass found here is not a defect to file.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { criteriaNamedBy } from "../lib/board-mirror";
import { UNREADABLE_COMMAND } from "../lib/issue-create-override";
import { BOARD_WRITE_FLAGS, payloadEditRefusal, payloadPrefix } from "../lib/payload-edit-guard";

const ROOT = join(import.meta.dir, "..");
const HOOK = join(ROOT, "hooks", "IssueCloseGuard.hook.ts");
const PAYLOAD = "Convergence Phase 2 — stop the false findings";
const MILESTONES: Record<string, string> = { "2655": PAYLOAD, "2714": "", "100": "Engine Phase 1 — the engine" };
const seen: Array<[string, string | null]> = [];
const lookup = (issue: string, repo: string | null): string => {
  seen.push([issue, repo]);
  if (!(issue in MILESTONES)) throw new Error(`no issue ${issue}`);
  return MILESTONES[issue];
};
const decide = (command: string) =>
  payloadEditRefusal(command, { prefix: "Convergence", milestoneOf: lookup, issueOf: () => ({ title: "Plain issue", body: "" }) });
const VALUELESS = new Set(["--remove-milestone"]);

/**
 * #2727: the guard reads a command with a bash grammar, so a board write the
 * shell runs is refused however it is quoted: inside a case statement in a
 * quoted substitution, a nested quoted substitution, an unquoted heredoc's
 * substitution, or ANSI-C quoting.
 */
describe("#2727: a board write the shell runs is read, whatever the quoting around it", () => {
  test.each([
    [`echo "$(case x in x) gh issue edit 2655 --add-label x;; esac)"`],
    [`gh issue comment 2714 --body "$(echo "$(echo ")")"; gh issue edit 2655 --add-label x)"`],
    [`gh issue comment 2714 --body-file - <<EOF\n$(gh issue edit 2655 --add-label x)\nEOF`],
    [`gh $'issue' edit 2655 --add-label x`],
    // #2735 review: spellings a text pre-check took out before the grammar read
    // them. ANSI-C escapes, locale quoting and a backslash-newline all reach gh
    // as the plain words.
    [`$'\\x67h' issue edit 2655 --body-file notes.md`],
    [`g$'h' issue edit 2655 --body-file x.md`],
    [`gh issue e$'dit' 2655 --add-label x`],
    [`gh issue $'\\x65dit' 2655 --title x`],
    [`gh issue e$"dit" 2655 --title x`],
    [`g\\\nh issue edit 2655 --title x`],
  ])("WITNESS: %s is refused", async cmd => {
    expect(await decide(cmd), cmd).not.toBeNull();
  });

  test("CONTROL: a quoted heredoc expands nothing, so nothing is written", async () => {
    expect(await decide(`cat <<'EOF'\n$(gh issue edit 2655 --add-label x)\nEOF`)).toBeNull();
  });

  // #2743: a command the grammar cannot read, that names gh, is refused as
  // unreadable rather than read a second way.
  test("WITNESS: a malformed gh issue edit is refused as unreadable", async () => {
    const cmd = `echo "$(printf case x)"; gh issue edit 2655 --add-label x`;
    expect(await decide(cmd)).toContain(UNREADABLE_COMMAND);
  });

  test("WITNESS: a board edit split across eval's arguments is refused (#2746 review round 2)", async () => {
    expect(await decide(`eval 'gh issue' edit 2655 --add-label x`)).not.toBeNull();
  });

  test("CONTROL: a malformed command that names no gh runs", async () => {
    expect(await decide(`echo "$(printf case x)"; ls`)).toBeNull();
  });
});

describe("#2713: a board write to a payload issue is refused", () => {
  test("the prefix is the payload spec's board.prefix, found through the engine spec's governs line", () => {
    expect(payloadPrefix(ROOT)).toBe("Convergence");
    expect(payloadPrefix(mkdtempSync(join(tmpdir(), "peg-nospecs-")))).toBeNull();
  });

  test.each(BOARD_WRITE_FLAGS.map(f => [f]))("%s on a payload issue is refused, and says to comment instead", async flag => {
    const r = await decide(`gh issue edit 2655 ${flag}${VALUELESS.has(flag) ? "" : " x"}`);
    expect(r).not.toBeNull();
    expect(r!).toContain("#2655");
    expect(r!).toContain(PAYLOAD);
    expect(r!).toContain("gh issue comment 2655");
  });

  test("the forms gh accepts: flags first, --repo, an env prefix, an =value, a URL, several issues", async () => {
    expect(await decide("gh issue edit --body-file b.md 2655")).toContain("#2655");
    expect(await decide("env -u GH_TOKEN gh issue edit 2655 --repo hornjason/rungate --add-label x")).toContain("#2655");
    expect(await decide("cd /tmp && gh issue edit 2655 --title=renamed")).toContain("#2655");
    expect(await decide("gh issue edit https://github.com/hornjason/rungate/issues/2655 -b x")).toContain("#2655");
    expect(await decide("gh issue edit 2714 2655 --add-label x")).toContain("#2655");
    seen.length = 0;
    await decide("gh issue edit 2655 -R hornjason/rungate --body x");
    await decide("gh issue edit https://github.com/o/r/issues/2655 --body x");
    expect(seen).toEqual([["2655", "hornjason/rungate"], ["2655", "o/r"]]);
  });

  test("CONTROL: an assignee, a comment, a view, and the same edit outside the family are allowed", async () => {
    expect(await decide("gh issue edit 2655 --add-assignee @me")).toBeNull();
    expect(await decide("gh issue comment 2655 --body-file c.md")).toBeNull();
    expect(await decide("gh issue view 2655 --json milestone")).toBeNull();
    expect(await decide("gh issue edit 2714 --body x")).toBeNull();
    expect(await decide("gh issue edit 100 --add-label x")).toBeNull();
    // No payload declared: the guard has nothing to protect.
    expect(await payloadEditRefusal("gh issue edit 2655 --body x", { prefix: null, milestoneOf: lookup, issueOf: () => ({ title: "Plain issue", body: "" }) })).toBeNull();
  });

  test("an edit it cannot check is refused, not allowed", async () => {
    expect(await decide("gh issue edit 999 --body x")).toContain("could not be read");
    expect(await decide("gh issue edit $N --body x")).toContain("does not name an issue");
    expect(await decide("gh issue edit --body x")).toContain("names no issue");
  });
});

describe("#2719 review round 1", () => {
  test("a backslash-continued edit is read as one command", async () => {
    expect(await decide("gh issue edit 2655 \\\n  --body-file /tmp/b.md")).toContain("#2655");
    expect(await decide("gh issue edit \\\n 2655 --title x")).toContain("#2655");
  });

  test("a milestone set that moves an issue into the payload family is refused", async () => {
    const r = await decide(`gh issue edit 2714 --milestone '${PAYLOAD}'`);
    expect(r).toContain("#2714");
    expect(r).toContain(PAYLOAD);
    expect(r).toContain("gh issue comment 2714");
    expect(await decide(`gh issue edit 2714 -m "${PAYLOAD}"`)).toContain("#2714");
    expect(await decide(`gh issue edit 2714 --milestone="${PAYLOAD}"`)).toContain("#2714");
  });

  test("CONTROL: a milestone set outside the family, on an issue outside it, is allowed", async () => {
    expect(await decide("gh issue edit 2714 --milestone 'Engine Phase 1 — the engine'")).toBeNull();
  });

  test("a payload that is declared but unreadable refuses a board edit instead of turning the guard off", async () => {
    const tree = (files: Record<string, string>) => {
      const root = mkdtempSync(join(tmpdir(), "peg-payload-"));
      mkdirSync(join(root, "specs"));
      for (const [name, text] of Object.entries(files)) writeFileSync(join(root, "specs", name), text);
      return root;
    };
    const gone = tree({ "ENGINE.md": "---\ngoverns: THE ENGINE. Payload: GONE.md\n---\n" });
    expect(() => payloadPrefix(gone)).toThrow(/GONE\.md/);
    expect(await payloadEditRefusal("gh issue edit 2655 --body x", { root: gone, milestoneOf: lookup }))
      .toContain("payload declaration");
    const noPrefix = tree({ "ENGINE.md": "---\ngoverns: THE ENGINE. Payload: PAY.md\n---\n", "PAY.md": "---\ntitle: x\n---\n" });
    expect(() => payloadPrefix(noPrefix)).toThrow(/board\.prefix/);
    expect(await payloadEditRefusal("gh issue edit 2655 --body x", { root: noPrefix, milestoneOf: lookup }))
      .toContain("payload declaration");
    // CONTROL: a tree that declares no payload still refuses nothing.
    const none = tree({ "ENGINE.md": "---\ngoverns: THE ENGINE\n---\n" });
    expect(payloadPrefix(none)).toBeNull();
    expect(await payloadEditRefusal("gh issue edit 2655 --body x", { root: none, milestoneOf: lookup, issueOf: () => ({ title: "Plain issue", body: "" }) })).toBeNull();
  });

  test("GH_REPO in the command's own env prefix names the repository; -R and a URL still win", async () => {
    seen.length = 0;
    await decide("env GH_REPO=o/other gh issue edit 2655 --body x");
    await decide("GH_REPO=o/other gh issue edit 2655 --body x");
    await decide("env GH_REPO=o/other gh issue edit 2655 -R o/r --body x");
    await decide("GH_REPO=o/other gh issue edit https://github.com/o/u/issues/2655 --body x");
    expect(seen).toEqual([["2655", "o/other"], ["2655", "o/other"], ["2655", "o/r"], ["2655", "o/u"]]);
  });

  test("text inside quotes is not split into commands", async () => {
    expect(await decide('gh issue comment 2655 --body "Note; gh issue edit 2655 --body x"')).toBeNull();
    expect(await decide("gh issue comment 2655 --body 'a | gh issue edit 2655 --title y & z'")).toBeNull();
    // A real edit after a quoted separator still counts.
    expect(await decide('echo "a;b" && gh issue edit 2655 --body x')).toContain("#2655");
  });
});

describe("#2719 review round 2: the command is read by the shell tokenizer the filing guard uses", () => {
  test("an escaped quote inside double quotes does not swallow the flags after it", async () => {
    expect(await decide('gh issue edit 2655 --add-assignee "x\\"y" --body "new"')).toContain("#2655");
  });

  test("a short flag with its value attached is the flag it is", async () => {
    expect(await decide("gh issue edit 2655 -bnew")).toContain("#2655");
    expect(await decide(`gh issue edit 2714 -m"${PAYLOAD}"`)).toContain("#2714");
    seen.length = 0;
    expect(await decide("gh issue edit 2655 -Ro/r --body x")).toContain("#2655");
    expect(seen).toEqual([["2655", "o/r"]]);
  });

  test("a redirection is not an issue, and an edit outside the family with one stays allowed", async () => {
    expect(await decide("gh issue edit 2714 --body-file b.md 2>&1")).toBeNull();
    expect(await decide("gh issue edit 2714 --body x >/dev/null")).toBeNull();
    expect(await decide("gh issue edit 2714 --body x > /tmp/out 2>/dev/null")).toBeNull();
    expect(await decide("gh issue edit 2714 --body x &> /tmp/out")).toBeNull();
    // The same redirections on a payload issue are still refused.
    expect(await decide("gh issue edit 2655 --body x 2>&1")).toContain("#2655");
    expect(await decide("gh issue edit 2655 2>&1 --body x")).toContain("#2655");
  });

  test("an edit inside bash -c is read too", async () => {
    expect(await decide("bash -c 'gh issue edit 2655 --body x'")).toContain("#2655");
  });

  test("board.prefix is read as YAML: a quoted prefix is the prefix, and unparsable frontmatter is a broken declaration", () => {
    const tree = (pay: string) => {
      const root = mkdtempSync(join(tmpdir(), "peg-yaml-"));
      mkdirSync(join(root, "specs"));
      writeFileSync(join(root, "specs", "ENGINE.md"), "---\ngoverns: THE ENGINE. Payload: PAY.md\n---\n");
      writeFileSync(join(root, "specs", "PAY.md"), pay);
      return root;
    };
    expect(payloadPrefix(tree('---\nboard:\n  scope: active\n  prefix: "Convergence"\n---\n'))).toBe("Convergence");
    expect(payloadPrefix(tree("---\nboard:\n  prefix: 'Convergence'\n---\n"))).toBe("Convergence");
    expect(() => payloadPrefix(tree("---\nboard: [unclosed\n---\n"))).toThrow(/PAY\.md/);
  });
});

describe("#2719 review round 3", () => {
  test("a quoted or escaped spelling of gh issue edit is read as the shell runs it", async () => {
    expect(await decide('gh "issue" edit 2655 --body x')).toContain("#2655");
    expect(await decide('"gh" issue edit 2655 --body new')).toContain("#2655");
    expect(await decide("gh iss\\ue edit 2655 --body new")).toContain("#2655");
    expect(await decide("g\\h issue ed\\it 2655 --body new")).toContain("#2655");
  });

  test("an attached value that starts with a dash, or with =, is the flag's value", async () => {
    expect(await decide('gh issue edit 2655 -b"---"')).toContain("#2655");
    expect(await decide("gh issue edit 2655 -b=x")).toContain("#2655");
    expect(await decide(`gh issue edit 2714 -m="${PAYLOAD}"`)).toContain("#2714");
  });

  test(">&file is a redirection wherever it sits", async () => {
    expect(await decide("gh issue edit 2655 >&/tmp/out --body x")).toContain("#2655");
    expect(await decide("gh issue edit 2714 >&/tmp/out --body x")).toBeNull();
  });

  test("a payload declaration is read across the frontmatter, and one it cannot read is broken, not absent", () => {
    const tree = (engine: string) => {
      const root = mkdtempSync(join(tmpdir(), "peg-decl-"));
      mkdirSync(join(root, "specs"));
      writeFileSync(join(root, "specs", "ENGINE.md"), engine);
      writeFileSync(join(root, "specs", "PAY.md"), "---\nboard:\n  prefix: Convergence\n---\n");
      return root;
    };
    expect(payloadPrefix(tree("---\ngoverns: >-\n  THE ENGINE.\n  Payload: PAY.md\n---\n"))).toBe("Convergence");
    expect(() => payloadPrefix(tree("---\ngoverns: THE ENGINE. Payload: the review spec\n---\n"))).toThrow(/Payload/);
  });
});

describe("#2719 review round 4", () => {
  const tree = (files: Record<string, string>) => {
    const root = mkdtempSync(join(tmpdir(), "peg-r4-"));
    mkdirSync(join(root, "specs"));
    for (const [name, text] of Object.entries(files)) writeFileSync(join(root, "specs", name), text);
    return root;
  };

  test("CRLF line endings and a byte-order mark do not hide a payload declaration", () => {
    const pay = "---\r\nboard:\r\n  prefix: Convergence\r\n---\r\n";
    expect(payloadPrefix(tree({ "ENGINE.md": "---\r\ngoverns: THE ENGINE. Payload: PAY.md\r\n---\r\n", "PAY.md": pay }))).toBe("Convergence");
    expect(payloadPrefix(tree({ "ENGINE.md": "﻿---\ngoverns: THE ENGINE. Payload: PAY.md\n---\n", "PAY.md": "﻿" + pay }))).toBe("Convergence");
  });

  test("only the governs value declares a payload; Payload: elsewhere in frontmatter is not a declaration", () => {
    const root = tree({
      "ENGINE.md": "---\ngoverns: THE ENGINE. Payload: PAY.md\n---\n",
      // Sorts before ENGINE.md, so it is read first.
      "A-NOTES.md": "---\ntitle: Payload: release notes\n---\n",
      "PAY.md": "---\nboard:\n  prefix: Convergence\n---\n",
    });
    expect(payloadPrefix(root)).toBe("Convergence");
  });

  test("an unknown flag takes no value, so it cannot swallow a board flag", async () => {
    expect(await decide("gh issue edit 2655 --some-valueless-flag --body new")).toContain("#2655");
    // And a value an unknown flag did take reads as an issue it cannot name: refused.
    expect(await decide("gh issue edit 2714 --some-flag value --body new")).toContain("does not name an issue");
    // The value flags it knows still take their value.
    expect(await decide("gh issue edit 2655 --add-assignee @me")).toBeNull();
    expect(await decide("gh issue edit 2655 --remove-assignee someone")).toBeNull();
  });

  test("a milestone that cannot be read names the credential it needs", async () => {
    const r = await payloadEditRefusal("gh issue edit 2655 --body x", {
      prefix: "Convergence",
      milestoneOf: () => { throw new Error("401 Bad credentials"); },
    });
    expect(r).toContain("could not be read");
    expect(r).toContain("GITHUB_TOKEN");
  });
});

describe("#2719 review round 5", () => {
  const tree = (files: Record<string, string>) => {
    const root = mkdtempSync(join(tmpdir(), "peg-r5-"));
    mkdirSync(join(root, "specs"));
    for (const [name, text] of Object.entries(files)) writeFileSync(join(root, "specs", name), text);
    return root;
  };

  test("trailing spaces on a frontmatter fence do not hide a declaration", () => {
    expect(payloadPrefix(tree({
      "ENGINE.md": "---  \ngoverns: THE ENGINE. Payload: PAY.md\n---   \n",
      "PAY.md": "--- \nboard:\n  prefix: Convergence\n---\t\n",
    }))).toBe("Convergence");
  });

  test("an issue URL names its own repository, whatever -R says", async () => {
    seen.length = 0;
    await decide("gh issue edit https://github.com/o/rungate/issues/2655 -R o/other --body x");
    expect(seen).toEqual([["2655", "o/rungate"]]);
  });

  test(">& with a space before its target is a redirection", async () => {
    expect(await decide('gh issue edit 2655 >& /dev/null --body "x"')).toContain("#2655");
    expect(await decide("gh issue edit 2655 2>& 1 --body x")).toContain("#2655");
    expect(await decide("gh issue edit 2714 >& /dev/null --body x")).toBeNull();
  });

  test("the module says an unreadable milestone costs a credential, not nothing", () => {
    const src = readFileSync(join(ROOT, "lib", "payload-edit-guard.ts"), "utf-8");
    expect(src).not.toContain("costs nothing an allowed edit would not");
    expect(src).toContain("GITHUB_TOKEN");
  });
});

describe("#2719 review round 6", () => {
  // gh 2.97's link and type flags, and a flag gh adds later: none is listed,
  // and each is refused, because only a known non-write is allowed.
  test.each([
    ["--parent 2600"], ["--remove-parent"], ["--add-sub-issue 2600"], ["--remove-sub-issue 2600"],
    ["--type bug"], ["--remove-type"], ["--a-flag-gh-adds-later x"], ["--a-flag-gh-adds-later=x"],
  ])("%s on a payload issue is refused", async flags => {
    expect(await decide(`gh issue edit 2655 ${flags}`)).toContain("#2655");
  });

  test("a value-taking link flag's value is not read as an issue", async () => {
    // Outside the family, so every issue named is looked up: a value read as
    // an issue is one nobody can name, and refused.
    seen.length = 0;
    expect(await decide("gh issue edit 2714 --parent 2600 --add-sub-issue 2601 --remove-sub-issue 2602 --type bug")).toBeNull();
    expect(seen).toEqual([["2714", null]]);
  });

  test("CONTROL: assignees, the repository and help stay allowed", async () => {
    expect(await decide("gh issue edit 2655 --add-assignee @me")).toBeNull();
    expect(await decide("gh issue edit 2655 --remove-assignee someone")).toBeNull();
    expect(await decide("gh issue edit 2655 -R hornjason/rungate --add-assignee @me")).toBeNull();
    expect(await decide("gh issue edit --help")).toBeNull();
  });

  test("a second spec declaring a payload is refused, not ignored", () => {
    const root = mkdtempSync(join(tmpdir(), "peg-r6-"));
    mkdirSync(join(root, "specs"));
    writeFileSync(join(root, "specs", "A-ENGINE.md"), "---\ngoverns: THE ENGINE. Payload: PAY-A.md\n---\n");
    writeFileSync(join(root, "specs", "B-ENGINE.md"), "---\ngoverns: THE OTHER. Payload: PAY-B.md\n---\n");
    writeFileSync(join(root, "specs", "PAY-A.md"), "---\nboard:\n  prefix: Convergence\n---\n");
    writeFileSync(join(root, "specs", "PAY-B.md"), "---\nboard:\n  prefix: Other\n---\n");
    expect(() => payloadPrefix(root)).toThrow(/both declare a payload/);
  });
});

describe("#2713: the hook runs the guard", () => {
  // A GitHub API that answers the milestone lookup, so the hook is driven end
  // to end through lib/github.ts with no network: issue 2655 is in the
  // payload family, 2714 in no milestone, and 500 cannot be read.
  const server = Bun.serve({
    port: 0,
    fetch(req) {
      const n = /\/repos\/hornjason\/rungate\/issues\/(\d+)$/.exec(new URL(req.url).pathname)?.[1];
      if (n === "2655") return Response.json({ number: 2655, milestone: { title: PAYLOAD } });
      if (n === "2714") return Response.json({ number: 2714, milestone: null });
      return new Response("unavailable", { status: 503 });
    },
  });
  afterAll(() => server.stop(true));

  const hook = async (command: string): Promise<string> => {
    const env: Record<string, string | undefined> = {
      ...process.env,
      GITHUB_API_URL: `http://127.0.0.1:${server.port}`,
      GITHUB_TOKEN: "fake-token-for-the-local-api",
    };
    delete env.GH_TOKEN;
    delete env.GH_REPO;
    const p = Bun.spawn(["bun", HOOK], {
      stdin: new TextEncoder().encode(JSON.stringify({ tool_name: "Bash", tool_input: { command } })),
      stdout: "pipe",
      stderr: "pipe",
      env: env as Record<string, string>,
    });
    const out = await new Response(p.stdout).text();
    await p.exited;
    return out;
  };

  test("a body edit on a payload issue is blocked", async () => {
    const out = await hook("gh issue edit 2655 -R hornjason/rungate --body-file b.md");
    expect(out).toContain('"decision":"block"');
    expect(out).toContain("gh issue comment 2655");
  });

  test("an edit whose milestone cannot be read is blocked", async () => {
    expect(await hook("gh issue edit 500 -R hornjason/rungate --add-label x")).toContain('"decision":"block"');
  });

  test("CONTROL: the same edit outside the family, and an assignee on a payload issue, pass", async () => {
    expect(await hook("gh issue edit 2714 -R hornjason/rungate --body-file b.md")).not.toContain('"decision":"block"');
    expect(await hook("gh issue edit 2655 -R hornjason/rungate --add-assignee @me")).not.toContain('"decision":"block"');
  });
});

/**
 * #4584: a release issue's body may not gain a criterion id by `gh issue edit`
 * (split from #4573, whose filing gate closes the `gh issue create` path).
 * The issues here sit outside the payload family, so the payload check passes
 * them and only this refusal can read the edit.
 */
describe("#4584: a body edit may not add a criterion id to a release issue", () => {
  const dir = mkdtempSync(join(tmpdir(), "peg-release-"));
  const ISSUES: Record<string, { title: string; body: string }> = {
    "5001": { title: "Release 1.2.3: ship it", body: "Cuts the release. This serves no criterion: a release." },
    "5002": { title: "Release 1.2.3: ship it", body: "Serves SC-9001 for the release." },
    "5003": { title: "Fix the widget", body: "Plain issue." },
    "5004": { title: "Fix the gadget", body: "Serves SC-9001." },
    "5005": { title: "Release 1.2.4: ship it", body: "This serves no criterion: a release." },
  };
  const issueOf = (issue: string) => {
    if (!(issue in ISSUES)) throw new Error(`no issue ${issue}`);
    return ISSUES[issue];
  };
  const release = (command: string) =>
    payloadEditRefusal(command, {
      prefix: "Convergence",
      milestoneOf: () => "",
      issueOf,
      criterionIds: ["SC-9001", "SC-9002"],
    });
  const bodyFile = (text: string): string => {
    const path = join(dir, `body-${Math.random().toString(36).slice(2)}.md`);
    writeFileSync(path, text);
    return path;
  };

  test("an edit leaving the body naming an id it did not name before is refused, quoting step 0", async () => {
    for (const cmd of [
      `gh issue edit 5001 --body "Serves SC-9002. Cuts the release."`,
      `gh issue edit 5001 --body-file ${bodyFile("Cuts the release.\nServes SC-9002")}`,
      `gh issue edit 5002 -b "Serves SC-9001 and SC-9002."`,
    ]) {
      const r = await release(cmd);
      expect(r, cmd).not.toBeNull();
      expect(r!).toContain("This serves no criterion: a release.");
      expect(r!).toContain("docs/guides/RELEASING.md step 0");
      expect(r!).toContain("SC-9002");
    }
  });

  test("CONTROL: an edit naming no new id is admitted", async () => {
    expect(await release(`gh issue edit 5001 --body "Reworded. This serves no criterion: a release."`)).toBeNull();
    // An id the body already named is not new.
    expect(await release(`gh issue edit 5002 --body "Serves SC-9001 still, reworded."`)).toBeNull();
    // #4902: a title is not one of the fixed forms, so an id in it is named by nothing.
    expect(await release(`gh issue edit 5001 --title "Release 1.2.3: SC-9002" `)).toBeNull();
    expect(await release(`gh issue edit 5001 --body-file ${bodyFile("No ids here")}`)).toBeNull();
    // Not a body or title write: nothing to read.
    expect(await release(`gh issue edit 5001 --add-assignee @me`)).toBeNull();
  });

  // #4915: the guard reads titles for WHICH issue is a release, and ids by `criteriaNamedBy`, which is
  // the reader closing-references decides with. A title-only id is named by nothing, so it is admitted;
  // the guard must give the same answer as that reader for every text, not its own.
  test("#4915: the guard's answer is criteriaNamedBy's for the same title and body", async () => {
    const cases: { cmd: string; title: string; body: string }[] = [
      { cmd: `gh issue edit 5005 --title "Release 1.2.4: SC-9002"`, title: "Release 1.2.4: SC-9002", body: "This serves no criterion: a release." },
      { cmd: `gh issue edit 5005 --body "Serves SC-9002."`, title: "Release 1.2.4: ship it", body: "Serves SC-9002." },
      { cmd: `gh issue edit 5005 --body "Cuts it, like SC-9002 does."`, title: "Release 1.2.4: ship it", body: "Cuts it, like SC-9002 does." },
    ];
    for (const c of cases) {
      const named = criteriaNamedBy({ title: c.title, body: c.body, number: 5005 }, ["SC-9001", "SC-9002"]).length > 0;
      expect(await release(c.cmd) !== null, c.cmd).toBe(named);
    }
  });

  test("#4902: an id after an issue's number in prose is named by nothing; on a `Serves` line it is named", async () => {
    expect(await release(`gh issue edit 5005 --body "Cuts it. #5005 (SC-9002)"`)).toBeNull();
    expect(await release(`gh issue edit 5005 --body "Cuts it. #4300 (SC-9002)"`)).toBeNull();
    expect(await release(`gh issue edit 5005 --body "Serves #5005 (SC-9002)"`)).toContain("SC-9002");
  });

  test("CONTROL: an issue whose title is not a release is read as before", async () => {
    expect(await release(`gh issue edit 5003 --body "Serves SC-9002."`)).toBeNull();
    // A title edit that makes it a release is read by its new title.
    expect(await release(`gh issue edit 5003 --title "Release 2.0.0: x" --body "Serves SC-9002."`)).not.toBeNull();
  });

  test("a retitle does not hide the edit: either title being a release reads it (review of #4584)", async () => {
    // Retitled away from a release while adding an id.
    expect(await release(`gh issue edit 5001 --title "Prep" --body "Serves SC-9002"`)).not.toBeNull();
    // Retitled into a release that already names an id: every id it names is new to a release.
    expect(await release(`gh issue edit 5004 --title "Release 3.0.0: gadget"`)).toContain("SC-9001");
    // CONTROL: a retitle of a non-release that stays one is read as before.
    expect(await release(`gh issue edit 5004 --title "Fix the gizmo"`)).toBeNull();
  });

  test("a tree with no payload declaration still reads a release issue (review of #4584)", async () => {
    const noPayload = (command: string) =>
      payloadEditRefusal(command, { prefix: null, issueOf, criterionIds: ["SC-9001", "SC-9002"] });
    expect(await noPayload(`gh issue edit 5001 --body "Serves SC-9002."`)).not.toBeNull();
    expect(await noPayload(`gh issue edit 5003 --body "Serves SC-9002."`)).toBeNull();
  });

  test("a body it cannot read is refused for a release issue, not allowed", async () => {
    expect(await release(`gh issue edit 5001 --body-file ${join(dir, "absent.md")}`)).toContain("could not be read");
    expect(await release(`gh issue edit 5001 --body-file -`)).toContain("could not be read");
    expect(await release(`gh issue edit 5001 --body-file /dev/stdin`)).toContain("stdin");
  });
});

/**
 * #4622: the hook reads the command before the shell runs it, so text the shell
 * resolves afterwards is not text it read. On a release issue that is refused,
 * with the reason naming what could not be read, and never admitted as if it
 * named no id. Every refusal has a control: a non-release issue is read as today.
 */
describe("#4622: a release edit whose text the hook cannot read is refused", () => {
  const dir = mkdtempSync(join(tmpdir(), "peg-unreadable-"));
  const ISSUES: Record<string, { title: string; body: string }> = {
    "5001": { title: "Release 1.2.3: ship it", body: "Cuts the release. This serves no criterion: a release." },
    "5003": { title: "Fix the widget", body: "Plain issue." },
  };
  const issueOf = (issue: string) => ISSUES[issue];
  const run = (command: string, root?: string) =>
    payloadEditRefusal(command, { prefix: "Convergence", milestoneOf: () => "", issueOf, criterionIds: ["SC-9001", "SC-9002"], root });
  const file = join(dir, "body.md");
  writeFileSync(file, "Reworded. This serves no criterion: a release.");

  test("an expanding --body is refused, naming the expansion", async () => {
    for (const body of ['"Closes $(echo SC-9002)"', '"Closes ${ID}"', '"Closes `echo SC-9002`"', '"Closes $ID"', "Closes-{SC-9001,SC-9002}"]) {
      const r = await run(`gh issue edit 5001 --body ${body}`);
      expect(r, body).toContain("shell expansion");
      expect(r!, body).toContain("could not be read");
    }
  });

  test("a body-file read from stdin under any name is refused", async () => {
    for (const path of ["-", "/dev/stdin", "/dev//stdin", "/dev/fd/0", "/proc/self/fd/0", "/proc/1234/fd/0"]) {
      const r = await run(`gh issue edit 5001 --body-file ${path}`);
      expect(r, path).toContain("it is stdin");
    }
    expect(await run(`gh issue edit 5001 --body-file - <<'EOF'\nCloses SC-9002\nEOF`)).toContain("it is stdin");
  });

  test("a body-file path the shell expands is refused", async () => {
    for (const path of ['"$(mktemp)"', "<(echo hi)", '"$BODY"', "`mktemp`", "{a,b}.md"]) {
      expect(await run(`gh issue edit 5001 --body-file ${path}`), path).toContain("holds a shell expansion");
    }
  });

  test("a body-file the same command writes is refused", async () => {
    for (const cmd of [
      `echo "Closes SC-9002" > ${file} && gh issue edit 5001 --body-file ${file}`,
      `printf x | tee ${file}; gh issue edit 5001 --body-file ${file}`,
      `cat > ${file} <<EOF\nCloses SC-9002\nEOF\ngh issue edit 5001 --body-file ${file}`,
      `cp other.md ./body.md && gh issue edit 5001 --body-file ${file}`,
    ]) {
      expect(await run(cmd), cmd).toContain("named elsewhere in the same command");
    }
  });

  test("a relative body-file is refused whatever the command does to the directory", async () => {
    for (const cmd of [
      `gh issue edit 5001 --body-file body.md`,
      `echo "Closes SC-9002" > body.md && gh issue edit 5001 -Fbody.md`,
      // A relative path after a cd is read from a directory this hook is not in.
      `cd ${dir} && gh issue edit 5001 --body-file body.md`,
      `bash -c 'cd ${dir} && gh issue edit 5001 --body-file body.md'`,
      `env -C ${dir} gh issue edit 5001 --body-file body.md`,
      // A cd spelled with quotes or a backslash is the same builtin (review round 5 of #4622).
      `c"d" ${dir} && gh issue edit 5001 --body-file body.md`,
      `\\cd ${dir} && gh issue edit 5001 --body-file body.md`,
      `'cd' ${dir} && gh issue edit 5001 --body-file body.md`,
    ]) {
      expect(await run(cmd), cmd).toContain("relative path");
    }
  });

  test("CONTROL: an existing body file named once, or read by two edits, is admitted", async () => {
    expect(await run(`gh issue edit 5001 --body-file ${file}`)).toBeNull();
    expect(await run(`gh issue edit 5001 --body-file ${file}; gh issue edit 5001 --body-file ${file}`)).toBeNull();
  });

  test("an expanding --title is refused where the issue is, or may become, a release", async () => {
    for (const cmd of [
      `gh issue edit 5001 --title "Fix $(date)"`, // already a release
      `gh issue edit 5003 --title "$T"`, // nothing literal rules a release out
      `gh issue edit 5003 --title "Release 2.0.$(echo 1): x"`,
      `gh issue edit 5003 --title "Rel$(echo ease) 2.0.0"`,
      `gh issue edit 5003 --title "Release 2.0.$$: x"`, // the shell's PID
      `gh issue edit 5003 --title "Release 2.0.$-: x"`, // the shell's flags
    ]) {
      const r = await run(cmd);
      expect(r, cmd).toContain("holds a shell expansion");
      expect(r!, cmd).toContain("is, or may become, a release");
    }
  });

  test("CONTROL: a non-release issue is read as today", async () => {
    expect(await run(`gh issue edit 5003 --title "Fix $(date)"`)).toBeNull();
    expect(await run(`gh issue edit 5003 --title "Release notes for {a,b}"`)).toBeNull();
    expect(await run(`gh issue edit 5003 --body "x $(date) \`y\` \${Z}"`)).toBeNull();
    expect(await run(`gh issue edit 5003 --body-file -`)).toBeNull();
    expect(await run(`gh issue edit 5003 --body-file /dev/stdin`)).toBeNull();
    expect(await run(`echo hi > ${file} && gh issue edit 5003 --body-file ${file}`)).toBeNull();
  });
});
