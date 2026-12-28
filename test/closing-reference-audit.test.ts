/**
 * A closing keyword GitHub will never act on (#1362).
 *
 * The live instance these cases are built from: PR #1208's body opens with the
 * keyword and `#1157` wrapped in backticks, the pull request merged, and
 * #1157 is still open while the same body says in prose that the work is done
 * and verified. `closingIssuesReferences` is empty.
 */

import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CLOSING_KEYWORDS,
  closingCriteria,
  closingRequirement,
  closingRequirementMessage,
  inertClosingMessage,
  inertClosingReferences,
  isDependencyManifest,
  isReleaseBumpOnly,
  isUpdateBotBump,
  owesNoClosingReference,
  partOfIssueNumbers,
  refsLinkedConflicts,
  refsLinkedMessage,
  refsNearMissLine,
  refsNearMisses,
  releaseCandidateRefs,
  releaseCarriers,
  sliceClaims,
  sliceClosesParent,
  sliceMessage,
  updateBotAuthored,
} from "../lib/closing-reference-audit";
import { UPDATE_BOT_LOGIN } from "../lib/github";
import { criterionAnswer, criterionMentionsOutsideForms, nearMissDeclaration, outOfFormLine } from "../lib/board-mirror";

// A version no release cut will carry (#4363): a fixture naming the version in
// package.json makes a final fail its own tree check (release-soak).
const CUT = "7.7.73";

// The real shape, reduced to the two lines that matter. Built by string
// concatenation so the backticks that cause the defect are unambiguous in the
// source rather than fighting with a template literal.
const BACKTICKED = "Fixes #1157".replace(/^/, "`").replace(/$/, "`");
const PR_1208_BODY = `${BACKTICKED}\n\n## #1157 — no code change; already fixed on main, and verified here\n`;

describe("a closing keyword inside markup GitHub does not scan", () => {
  test("the live instance: a backticked keyword is reported", () => {
    const refs = inertClosingReferences(PR_1208_BODY);
    expect(refs.map(r => r.issue)).toEqual([1157]);
    expect(refs[0]!.reason).toBe("code-span");
    // The heading two lines down names the same issue with NO keyword, and
    // must not be read as a second occurrence.
    expect(refs).toHaveLength(1);
  });

  test("a fenced block swallows it too", () => {
    const body = "Here is what not to write:\n\n```\nFixes #42\n```\n";
    const refs = inertClosingReferences(body);
    expect(refs.map(r => r.issue)).toEqual([42]);
    expect(refs[0]!.reason).toBe("fenced-block");
  });

  test("a keyword in ordinary prose is NOT reported — it works, so it is not a finding", () => {
    // The control. Without it every case above is satisfied by a function
    // that reports every closing keyword it sees, which would fire on every
    // correctly written pull request in the repository.
    expect(inertClosingReferences("Fixes #1157\n")).toEqual([]);
    expect(inertClosingReferences("Closes #42 and resolves #43\n")).toEqual([]);
  });

  test("every documented keyword is recognised, and the list is the binding", () => {
    for (const kw of CLOSING_KEYWORDS) {
      const refs = inertClosingReferences("`" + kw + " #7`");
      expect(refs.map(r => r.issue), `${kw} should be recognised`).toEqual([7]);
    }
    // Something that is not a closing keyword must not be read as one.
    expect(inertClosingReferences("`addresses #7`")).toEqual([]);
    expect(inertClosingReferences("`see #7`")).toEqual([]);
  });
});

describe("the negations this repository actually writes", () => {
  // The negative control, pinned to the corpus rather than to an opinion about
  // it: these six lines are VERBATIM from merged pull request bodies on
  // hornjason/pai-harness, read at 2026-10-23T15:31Z and quoted character for
  // character. Loosening adjacency to "within 40 characters" over the same 65
  // merged pull requests fires on 21 candidates, 19 of them false; every line
  // below is one of those 19.
  const NEGATIONS = [
    // PR #1233
    "Fixes nothing automatically; #1167 stays open for its intent half.",
    // PR #1020
    "Closes nothing — #523 stays open, and the reason is in the last section.",
    // PR #1006
    "Fixes nothing on its own — leaving #713 open for SC-4 and SC-5.",
    // PR #976
    "Refs #910, #713. Neither issue is closed by this PR — #910 SC-5 and #713 SC-4/SC-5 are still open, for the reasons recorded on each.",
    // PR #1308 — prose about a DIFFERENT issue, not a denial about this one.
    "| #1281 | the count keyed on head branch NAME | fixed, merged as #1288 |",
    // PR #1236
    "Read, not fixed, and none made trivial by this: #1173, #1186, #1167, #1204. #1207 is already closed.",
  ];

  test("none of them is reported, in prose or in backticks", () => {
    for (const line of NEGATIONS) {
      expect(inertClosingReferences(line), line).toEqual([]);
      expect(inertClosingReferences("`" + line + "`"), "backticked: " + line).toEqual([]);
    }
  });

  test("a backticked keyword with no number beside it is not a reference", () => {
    // Verbatim from PR #1236, and the sharpest near-miss in the corpus: a
    // backticked number and a backticked keyword, in the same sentence, in
    // separate code spans. Everything this detector looks for is present
    // except the one thing it requires.
    const line = "so `Part of #1168` and not `Fixes`.";
    expect(inertClosingReferences(line)).toEqual([]);
  });

  test("a keyword bound to ONE number does not capture the next number", () => {
    // `Fixes #1237` followed by `#1226 stays open` — the real PR #1252 shape.
    // The keyword is live and belongs to 1237; 1226 is a bystander.
    const body = "`Fixes #1237`\n\n#1226 stays open: the tolerance is separate.\n";
    expect(inertClosingReferences(body).map(r => r.issue)).toEqual([1237]);
  });
});

describe("the report", () => {
  test("one issue named twice is one finding", () => {
    const body = "`Fixes #1157` and again `closes #1157`\n";
    expect(inertClosingReferences(body)).toHaveLength(1);
  });

  test("the message names the issue, the markup and the remedy", () => {
    const msg = inertClosingMessage(inertClosingReferences(PR_1208_BODY), 1208, new Set(), 0);
    expect(msg).toContain("#1157");
    expect(msg).toContain("code-span");
    expect(msg).toContain("closingIssuesReferences");
    // A check without a remedy is an obstacle — self-referential-tests.md.
    expect(msg).toContain("Remove the backticks");
  });

  // #3227: PR #3223 linked #3222 and quoted `fix(#1103` in a code span. The
  // refusal said "has no closingIssuesReferences" anyway, and two sessions
  // diagnosed a registration race and a token that cannot see links.
  test("a pull request that links issues is told which, and is not told it links none", () => {
    const body = "Fixes #3222\n\nQuoted: `fix(#1103` and `fix(#72`.\n";
    const msg = inertClosingMessage(inertClosingReferences(body), 3223, new Set([3222]), 1);
    expect(msg).not.toContain("has no closingIssuesReferences");
    expect(msg).toContain("links #3222");
    expect(msg).toContain("#1103");
    expect(msg).toContain("so those issues are not among them");
  });

  test("several linked issues are all named, in order", () => {
    const msg = inertClosingMessage(inertClosingReferences("`Fixes #9`\n"), 5, new Set([30, 4]), 2);
    expect(msg).toContain("links #4, #30");
    expect(msg).toContain("so that issue is not among them");
    expect(msg).not.toContain("has no closingIssuesReferences");
  });

  // AI review round 1: only other-repository nodes → in-repo set empty, yet
  // the field is not empty, so "has no closingIssuesReferences" is false.
  test("a field holding only other-repository links is not called empty", () => {
    const msg = inertClosingMessage(inertClosingReferences("`Fixes #9`\n"), 7, new Set(), 1);
    expect(msg).not.toContain("has no closingIssuesReferences");
    expect(msg).toContain("1 closing reference(s) read, none of them in this repository");
  });

  // Round 5: "not among them" is false of an issue already in the linked set.
  test("an inert reference to an issue that is linked is not called unlinked", () => {
    const msg = inertClosingMessage(
      inertClosingReferences("`Fixes #4`\n`Fixes #9`\n"),
      7,
      new Set([4]),
      1,
    );
    expect(msg).toContain("(issue #9)");
    expect(msg).not.toContain("(issue #4)");
    expect(msg).toContain("so that issue is not among them");
  });

  // Round 6: with every inert reference already linked, "not among them" is false.
  test("an inert reference that is itself linked never claims it is not among them", () => {
    const msg = inertClosingMessage(inertClosingReferences("`Fixes #4`\n"), 7, new Set([4]), 1);
    expect(msg).not.toContain("not among them");
  });

  // Round 4 (info): the sentence has four branches; pin each one's whole first
  // line so a wording or agreement defect in any branch turns this red.
  test("each branch's opening line is pinned in full", () => {
    const one = inertClosingReferences("`Fixes #9`\n");
    const two = inertClosingReferences("`Fixes #9` and `Fixes #8`\n");
    const first = (m: string) => m.split("\n")[0];
    expect(first(inertClosingMessage(one, 7, new Set(), 0))).toBe(
      "PR #7 has no closingIssuesReferences, and its body names an issue with a closing keyword that the markdown parser cannot see:",
    );
    expect(first(inertClosingMessage(two, 7, new Set(), 2))).toBe(
      "PR #7 has 2 closing reference(s) read, none of them in this repository, and its body names issues with a closing keyword that the markdown parser cannot see:",
    );
    expect(first(inertClosingMessage(one, 7, new Set([4]), 1))).toBe(
      "PR #7 links #4, and its body also names an issue with a closing keyword that the markdown parser cannot see, so that issue is not among them:",
    );
    expect(first(inertClosingMessage(two, 7, new Set([4]), 1))).toBe(
      "PR #7 links #4, and its body also names issues with a closing keyword that the markdown parser cannot see, so those issues are not among them:",
    );
  });

  test("an empty linked set still says it links nothing", () => {
    const msg = inertClosingMessage(inertClosingReferences(PR_1208_BODY), 1208, new Set(), 0);
    expect(msg).toContain("has no closingIssuesReferences");
    expect(msg).not.toContain("not among them");
  });
});

/**
 * SC-2827, ADR-031 decision 3: the deciders behind the update bot's exemption.
 * `test/audit-closing-references.test.ts` runs them through the command.
 */
describe("the update bot's dependency bump", () => {
  const RENOVATE = { login: "renovate", __typename: "Bot" };

  test("the bot is the one ADR-031 names, spelled as REST spells it", () => {
    expect(UPDATE_BOT_LOGIN).toBe("renovate[bot]");
  });

  test("the bot is read from the account type and the login together", () => {
    expect(updateBotAuthored(RENOVATE)).toBe(true);
    expect(updateBotAuthored({ login: "renovate", __typename: "User" })).toBe(false);
    expect(updateBotAuthored({ login: "renovate[bot]", __typename: "Bot" })).toBe(false);
    expect(updateBotAuthored({ login: "dependabot", __typename: "Bot" })).toBe(false);
    expect(updateBotAuthored(null)).toBe(false);
  });

  test("a manifest is matched by file name in any directory, and a lookalike is not", () => {
    for (const p of ["package.json", "bun.lock", ".bun-version", "Dockerfile", "Dockerfile.l4", "dashboard/bun.lock", "a/b/package.json"]) {
      expect(isDependencyManifest(p), p).toBe(true);
    }
    for (const p of ["package.json.bak", "bun.lockb", "docs/bun.lock.md", "x/notDockerfile", "package-lock.json", "lib/x.ts"]) {
      expect(isDependencyManifest(p), p).toBe(false);
    }
  });

  test("a bump is every file a manifest or owned, and at least one file", () => {
    expect(isUpdateBotBump(["package.json", ".github/workflows/ci.yml", ".claude/rules/x.md"], RENOVATE)).toBe(true);
    expect(isUpdateBotBump(["package.json", "lib/x.ts"], RENOVATE)).toBe(false);
    expect(isUpdateBotBump([], RENOVATE)).toBe(false);
    expect(isUpdateBotBump(["package.json"], { login: "a-person", __typename: "User" })).toBe(false);
  });

  test("the two exemptions are decided in one place", () => {
    expect(owesNoClosingReference(["SUCCESS.md"], null)).toBe(true);
    expect(owesNoClosingReference(["bun.lock"], RENOVATE)).toBe(true);
    expect(owesNoClosingReference(["bun.lock"], null)).toBe(false);
  });
});

/**
 * #3847, serves no criterion (SC-2609 and SC-2616 keep their spelling rule):
 * the refusal names a near miss, `criterionAnswer` still does not answer.
 */
describe("#3847: the criterion refusal names a near-miss declaration", () => {
  const criteria = { ids: ["SC-1"], unticked: [] };
  const refuse = (title: string, body: string) => {
    const f = closingRequirement(
      ["lib/x.ts"], null, new Map([[7, { title, body }]]), criteria, "", 1, "o/r", "rerun-it",
    );
    expect(f?.kind).toBe("NO_CRITERION");
    return closingRequirementMessage(f!, 9);
  };

  test("#4902: the refusal names the fixed forms an issue may use", () => {
    const msg = refuse("t", "Criteria served: SC-1");
    expect(msg).toContain('"## Criteria this serves" heading');
    expect(msg).toContain('"It serves" or "Serves"');
    expect(msg).toContain("an id anywhere else is not read");
  });

  // SC-2852: letter case no longer matters; spacing and spelling still do.
  test("SC-2852: 'Serves no criterion: x' answers, in any letter case", () => {
    for (const body of ["Serves no criterion: cleanup", "SERVES NO CRITERION", "Serves No Criterion"]) {
      expect(criterionAnswer({ title: "t", body }, ["SC-1"]).servesNone).toBe(true);
      expect(criterionAnswer({ title: "t", body }, ["SC-1"]).answered).toBe(true);
      expect(nearMissDeclaration(body)).toBeNull();
    }
    expect(criterionAnswer({ title: "Serves No Criterion", body: "" }, ["SC-1"]).answered).toBe(true);
  });

  test("SC-2852: another spelling still answers nothing, and the refusal names it", () => {
    const msg = refuse("t", "Serves  No Criterion: cleanup");
    expect(msg).toContain('#7: Found "Serves  No Criterion" — the declaration is "serves no criterion" with single spaces, in any letter case');
    expect(nearMissDeclaration("Serves  No Criterion: cleanup")).toBe("Serves  No Criterion");
    expect(criterionAnswer({ title: "t", body: "Serves  No Criterion" }, ["SC-1"]).answered).toBe(false);
    expect(criterionAnswer({ title: "t", body: "Observes No Criterion" }, ["SC-1"]).answered).toBe(false);
  });

  test("the exact literal passes as today", () => {
    const f = closingRequirement(
      ["lib/x.ts"], null, new Map([[7, { title: "t", body: "It serves no criterion." }]]), criteria, "", 1, "o/r", "r",
    );
    expect(f).toBeNull();
    expect(nearMissDeclaration("serves no criterion")).toBeNull();
  });

  test("a body with neither gets no near-miss line", () => {
    const msg = refuse("t", "nothing declared here");
    expect(msg).not.toContain("Found ");
    expect(msg).toEndWith("re-run this check after: rerun-it");
  });

  test("a misspelling sitting after a good declaration is still what is reported", () => {
    expect(nearMissDeclaration("serves no criterion, Serves  No Criterion")).toBe("Serves  No Criterion");
  });
});

describe("#3847: nearMissDeclaration matches the phrase, not a longer word or a line break", () => {
  test("a longer word ending in 'serves' is not a near miss", () => {
    expect(nearMissDeclaration("Observes No Criterion")).toBeNull();
    expect(nearMissDeclaration("Preserves no criterion")).toBeNull();
  });
  test("a break between the words is not spanned", () => {
    expect(nearMissDeclaration("Serves\nno criterion")).toBeNull();
    expect(nearMissDeclaration("Serves  No   Criterion")).toBe("Serves  No   Criterion");
    expect(nearMissDeclaration("Serves\tno criterion")).toBe("Serves\tno criterion");
  });
});

// #3888: a release's `Fixes` named #3750 and #3768, each a criterion's only open issue.
describe("#3888: a release pull request never closes an issue that carries a criterion", () => {
  const criteria = { ids: ["CRC-B8"], unticked: ["CRC-B8"] };
  const carrier = { title: "CRC-B8: Every finding is answered", body: "## Criteria this serves\n\nCRC-B8" };
  const releaseIssue = { title: "Release 0.8.58", body: "This serves no criterion: a release." };
  const check = (title: string | null, issues: [number, { title: string; body: string }][], body = "") =>
    closingRequirement(["package.json", ".github/workflows/closing-references.yml"], null, new Map(issues), criteria, body, issues.length, "o/r", "rerun-it", title);

  test("a release PR whose Fixes is a criterion carrier is refused, naming the carrier and its criterion", () => {
    const f = check("chore(release): 0.8.58 — x", [[3768, carrier]], "Fixes #3768. This PR does not complete CRC-B8.");
    expect(f?.kind).toBe("RELEASE_CLOSES_CARRIER");
    const msg = closingRequirementMessage(f!, 3879);
    expect(msg).toContain("#3768 (CRC-B8)");
  });

  test("the same body on a PR that is not a release is judged by the ordinary rule", () => {
    expect(check("Fix a thing", [[3768, carrier]], "Fixes #3768. This PR does not complete CRC-B8.")).toBeNull();
    expect(check(null, [[3768, carrier]], "Fixes #3768. This PR does not complete CRC-B8.")).toBeNull();
  });

  test("a release PR closing an issue that names an already-ticked criterion is not refused", () => {
    const ticked = closingRequirement(["package.json"], null, new Map([[3768, carrier]]), { ids: ["CRC-B8"], unticked: [] }, "", 1, "o/r", "r", "chore(release): 0.8.58");
    expect(ticked).toBeNull();
  });

  test("a release PR closing only its own release issue passes", () => {
    expect(check("chore(release): 0.8.58 — x", [[3878, releaseIssue]])).toBeNull();
  });

  test("a carrier among the release issues refuses the whole PR", () => {
    expect(check("chore(release): 0.8.58", [[3768, carrier], [3878, releaseIssue]])?.kind).toBe("RELEASE_CLOSES_CARRIER");
  });
});

// #4303: a candidate's PR refers to its version's release issue and closes nothing; the final closes it.
describe("#4303: a release candidate's PR may close nothing when it refers to its version's open release issue", () => {
  const open = (issue: number, title: string) => ({ issue, state: "open", title });
  const noIssue = (title: string | null, refs: ReturnType<typeof open>[]) =>
    closingRequirement(["package.json"], null, new Map(), { ids: [], unticked: [] }, "Refs #4191", 0, "o/r", "rerun-it", title, refs);

  test("an -rc.N title with an open `Release <same version>` issue owes no closing reference", () => {
    expect(noIssue(`chore(release): ${CUT}-rc.0`, [open(4191, `Release ${CUT}: ships x`)])).toBeNull();
    expect(noIssue(`chore(release): ${CUT}-rc.12 — pin`, [open(4191, `Release ${CUT}`)])).toBeNull();
  });

  test("a final's title, a closed issue, another version or another title is refused NO_ISSUE", () => {
    const issue = open(4191, `Release ${CUT}: ships x`);
    expect(noIssue(`chore(release): ${CUT}`, [issue])?.kind).toBe("NO_ISSUE");
    expect(noIssue(`chore(release): ${CUT}-rc.0`, [{ ...issue, state: "closed" }])?.kind).toBe("NO_ISSUE");
    expect(noIssue(`chore(release): ${CUT}-rc.0`, [open(4191, "Fix the thing")])?.kind).toBe("NO_ISSUE");
    expect(noIssue(`chore(release): ${CUT}-rc.0`, [open(4191, `Release ${CUT}0: x`)])?.kind).toBe("NO_ISSUE");
    expect(noIssue(`chore(release): ${CUT}-rc.0`, [open(4191, `Release ${CUT.slice(0, -1)}: x`)])?.kind).toBe("NO_ISSUE");
    expect(noIssue(`feat: ${CUT}-rc.0`, [issue])?.kind).toBe("NO_ISSUE");
    expect(noIssue(null, [issue])?.kind).toBe("NO_ISSUE");
    expect(noIssue(`chore(release): ${CUT}-rc.0`, [])?.kind).toBe("NO_ISSUE");
  });

  test("a candidate-titled PR that changes anything beyond the bump, the standing line and the pins still owes a reference", () => {
    const issue = [open(4191, `Release ${CUT}: ships x`)];
    const withPaths = (paths: string[]) => closingRequirement(paths, null, new Map(), { ids: [], unticked: [] }, "Refs #4191", 0, "o/r", "rerun-it", `chore(release): ${CUT}-rc.0`, issue);
    expect(withPaths(["lib/x.ts", "package.json"])?.kind).toBe("NO_ISSUE");
    expect(withPaths(["lib/x.ts"])?.kind).toBe("NO_ISSUE");
    expect(withPaths(["package.json", "SUCCESS.md", ".github/workflows/closing-references.yml"])).toBeNull();
    expect(withPaths([])?.kind).toBe("NO_ISSUE");
  });

  // #4398: a worker branch always adds its claim file, so a worker-cut candidate carries one.
  test("#4398: claim files under .claude/file-claims/ do not stop a candidate reading as bump-only", () => {
    const claim = ".claude/file-claims/w~4346-x.json";
    expect(isReleaseBumpOnly(["package.json", "SUCCESS.md", ".github/workflows/ai-review.yml", claim])).toBe(true);
    const issue = [open(4191, `Release ${CUT}: ships x`)];
    const paths = ["package.json", "SUCCESS.md", ".github/workflows/ai-review.yml", claim];
    expect(closingRequirement(paths, null, new Map(), { ids: [], unticked: [] }, "Refs #4191", 0, "o/r", "rerun-it", `chore(release): ${CUT}-rc.3`, issue)).toBeNull();
  });

  test("#4398: any other extra path, or a diff of claim files alone, is not bump-only", () => {
    expect(isReleaseBumpOnly(["package.json", "lib/x.ts", ".claude/file-claims/w~1-x.json"])).toBe(false);
    expect(isReleaseBumpOnly([".claude/file-claims/w~1-x.json"])).toBe(false);
    expect(isReleaseBumpOnly(["package.json", ".claude/other.json"])).toBe(false);
    expect(isReleaseBumpOnly(["package.json", ".claude/file-claims/sub/x.json"])).toBe(false);
    expect(isReleaseBumpOnly(["package.json", ".claude/file-claims/x.md"])).toBe(false);
  });

  test("a Refs list is read whole: the second issue counts for the candidate exemption and for the #4180 conflict guard", () => {
    expect(releaseCandidateRefs(`chore(release): ${CUT}-rc.0`, "Refs #100, #4191 and #7", "o/r")).toEqual([7, 100, 4191]);
    const body = "Refs #100, #140\n\nMerging this must not close #140.";
    expect(refsLinkedConflicts(new Set([140]), body, "o/r").map(c => c.issue)).toEqual([140]);
    expect(refsLinkedConflicts(new Set([140]), "Refs #100. Closes #140", "o/r")).toEqual([]);
  });

  test("#4846: Part of is read by its own reader, Refs wins when a body says both, and the message names each", () => {
    expect(partOfIssueNumbers("Part of #1624, #7 and `Part of #9`", "o/r", () => true)).toEqual(new Set([1624, 7, 9]));
    expect(partOfIssueNumbers("Part of #1624, and #7", "o/r", () => true)).toEqual(new Set([1624, 7]));
    expect(partOfIssueNumbers("Part of #1, and #2, and #3", "o/r", () => true)).toEqual(new Set([1, 2, 3]));
    expect(releaseCandidateRefs(`chore(release): ${CUT}-rc.0`, "Part of #5", "o/r")).toEqual([]);
    const both = refsLinkedConflicts(new Set([1, 2]), "Refs #1\nPart of #2\nPart of #1", "o/r");
    expect(both.map(c => [c.issue, c.keyword])).toEqual([[1, "Refs"], [2, "Part of"]]);
    expect(refsLinkedMessage(both, 9)).toContain("says Refs #1 and Part of #2 in its body");
  });

  test("releaseCandidateRefs reads `Refs #N` of this repository outside code, only for a candidate's title", () => {
    const body = "Refs #4191 and refs other/repo#7\n\n`Refs #9`\n";
    expect(releaseCandidateRefs(`chore(release): ${CUT}-rc.0`, body, "o/r")).toEqual([4191]);
    expect(releaseCandidateRefs(`chore(release): ${CUT}`, body, "o/r")).toEqual([]);
    expect(releaseCandidateRefs(`chore(release): ${CUT}-rc.0`, "Fixes #4191", "o/r")).toEqual([]);
  });
});

// #4104: the refusal named "Refs" as the remedy even when the carrier was the release issue itself.
describe("#4104: the release-carrier refusal gives each carrier the remedy that fits it", () => {
  const criteria = { ids: ["SC-12"], unticked: ["SC-12"] };
  const ownRelease = { title: "Release 0.8.59: ships SC-12", body: "## Criteria this serves\n\nShips SC-12 among others." };
  const carrier = { title: "SC-12: Bootstrap scans docs", body: "## Criteria this serves\n\nSC-12" };
  const message = (issues: [number, { title: string; body: string }][]) => {
    const f = closingRequirement(["package.json"], null, new Map(issues), criteria, "", issues.length, "o/r", "rerun-it", "chore(release): 0.8.59 — x");
    expect(f?.kind).toBe("RELEASE_CLOSES_CARRIER");
    return closingRequirementMessage(f!, 3970);
  };

  test("the release issue itself is told to reword its body, never to switch to Refs", () => {
    const msg = message([[3967, ownRelease]]);
    expect(msg).toContain("#3967 (SC-12)");
    expect(msg).toContain("reword that issue's body");
    expect(msg).toContain("serves no criterion: a release.");
    expect(msg).toContain("rerun-it");
    expect(msg).not.toContain('to "Refs"');
    expect(msg).not.toContain('Change its closing keyword');
  });

  test("a separate carrier keeps the Refs remedy and the release issue is not told to reword", () => {
    const msg = message([[3768, carrier]]);
    expect(msg).toContain('closing keyword in the body to "Refs"');
    expect(msg).toContain('say "Fixes #<release issue>"');
    expect(msg).not.toContain("reword that issue's body");
  });

  test("both kinds named: each remedy names its own issue number", () => {
    const msg = message([[3768, carrier], [3967, ownRelease]]);
    const refs = msg.split("\n").find(l => l.includes('to "Refs"'))!;
    const reword = msg.split("\n").find(l => l.includes("reword that issue's body"))!;
    expect(refs).toContain("#3768");
    expect(refs).not.toContain("For #3967");
    expect(reword).toContain("#3967");
    expect(reword).not.toContain("#3768");
  });
});

// #4902 (was #4421 and #4427): an id written after another issue's number was patched out
// one spelling at a time. The reader now takes an id only from a fixed form (a `Serves`
// line or the `## Criteria this serves` section), so no spelling of prose is read.
describe("#4902: a release or linked issue carries a criterion only through a fixed form", () => {
  const criteria = { ids: ["SC-12", "SC-13"], unticked: ["SC-12", "SC-13"] };
  const TITLE = "chore(release): 0.7.4 — x";
  const run = (issue: { title: string; body: string }, prBody = "") =>
    closingRequirement(["package.json"], null, new Map([[4346, issue]]), criteria, prBody, 1, "o/r", "r", TITLE);
  const SPELLINGS = [
    "#4300 (SC-12)",
    "#4300: SC-12",
    "#4300 — SC-12",
    "#4300 SC-12",
    "#4300 (SC-12, SC-13)",
    "#4300: SC-12 and SC-13",
    "#4300 SC-12 / SC-13",
    "#4300 -> SC-12", // never patched on main: the denylist missed it
    "see #4300, which reads SC-12", // never patched either
  ];

  for (const spelling of SPELLINGS) {
    test(`\`${spelling}\` in prose names no carrier, on a release issue or any other: an empty PR body passes`, () => {
      const release = { title: "Release 0.7.4", body: `Serves no criterion: a release.\n- ${spelling} reads it` };
      const other = { title: "Wire the parser", body: `Serves no criterion.\n- ${spelling} reads it` };
      expect(releaseCarriers(TITLE, new Map([[4346, release], [4350, other]]), criteria)).toEqual([]);
      expect(run(release)).toBeNull();
      expect(run(other)).toBeNull();
    });
  }

  test("a `Serves` line names a carrier, on any linked issue", () => {
    const body = { title: "Release 0.7.4", body: "- #4300 (SC-12) reads it\nIt serves SC-13." };
    expect(releaseCarriers(TITLE, new Map([[4346, body]]), criteria).map(c => c.ids)).toEqual([["SC-13"]]);
    expect(run(body)?.kind).toBe("RELEASE_CLOSES_CARRIER");
    const other = { title: "Wire the parser", body: "Serves SC-12." };
    expect(run(other)?.kind).toBe("RELEASE_CLOSES_CARRIER");
  });

  test("the `## Criteria this serves` section names a carrier; the same id in prose beside it does not", () => {
    const body = { title: "Wire the parser", body: "Follow-up to #80 (SC-12).\n\n## Criteria this serves\n\n- SC-13\n" };
    expect(releaseCarriers(TITLE, new Map([[77, body]]), criteria).map(c => [c.issue, c.ids])).toEqual([[77, ["SC-13"]]]);
  });

  test("a release issue naming only another issue's id in prose answers nothing: the gate asks for a criterion", () => {
    const release = { title: "Release 0.7.4", body: "- #4300 (SC-12) reads it" };
    expect(run(release)?.kind).toBe("NO_CRITERION");
  });

  test("the line is NAMED, not decided on: the near-miss lister reports the id outside a form", () => {
    const body = { title: "Release 0.7.4", body: "Carries:\n- #4300 (SC-12) reads it" };
    const mentions = criterionMentionsOutsideForms(body, criteria.ids);
    expect(mentions.map(m => [m.line, m.ids])).toEqual([[2, ["SC-12"]]]);
    expect(outOfFormLine(4346, mentions[0]!)).toContain("#4346 line 2");
  });
});

describe("#4296: a criterion a spec tables as retired is not owed a tick", () => {
  const roots: string[] = [];
  afterAll(() => roots.forEach(r => rmSync(r, { recursive: true, force: true })));

  /** A checkout whose specs are the given name → text pairs. */
  const checkout = (specs: Record<string, string>): string => {
    const root = mkdtempSync(join(tmpdir(), "closing-retired-"));
    roots.push(root);
    mkdirSync(join(root, "specs"));
    for (const [name, text] of Object.entries(specs)) writeFileSync(join(root, "specs", name), text);
    return root;
  };

  // The shape of specs/GATE-CONTRACTS-SPEC.md's SC-1719: a table row under
  // "Deliberately not adopted" and the criterion line left unchecked.
  const RETIRED_SPEC = [
    "# Fixture",
    "",
    "## Deliberately not adopted",
    "",
    "| Criterion | What it asserted |",
    "|---|---|",
    "| SC-9201 | a thing that was retired |",
    "",
    "## Success Criteria",
    "",
    "- [ ] SC-9201: retired, left unchecked",
    "- [ ] SC-9202: still owed",
    "- [x] SC-9203: ticked",
    "",
  ].join("\n");

  test("a tabled retired id leaves unticked; an untabled unticked id stays; ids keeps both", () => {
    const c = closingCriteria(checkout({ "RETIRED-SPEC.md": RETIRED_SPEC }))!;
    expect(c.unticked).toEqual(["SC-9202"]);
    expect(c.ids).toContain("SC-9201");
    expect(c.ids).toContain("SC-9202");
  });

  test("an id tabled in one spec but unticked and untabled in another that states it stays unticked", () => {
    const tableOnly = "# A\n\n## Deliberately not adopted\n\n| SC-9301 | retired here |\n";
    const stater = "# B\n\n- [ ] SC-9301: owed here\n";
    const c = closingCriteria(checkout({ "A-SPEC.md": tableOnly, "B-SPEC.md": stater }))!;
    expect(c.unticked).toEqual(["SC-9301"]);
    expect(c.ids).toContain("SC-9301");
  });

  test("a row outside the heading does not retire the id", () => {
    const text = "# C\n\n## Other\n\n| SC-9401 | not under the heading |\n\n- [ ] SC-9401: owed\n";
    expect(closingCriteria(checkout({ "C-SPEC.md": text }))!.unticked).toEqual(["SC-9401"]);
  });
});

// #4902 (ruling: option B, issuecomment-7866394716): `Refs`/`Part of` written straight before a `#N` is still
// refused; any other spelling beside a linked issue is NAMED with its line number, never decided on.
describe("#4902: a near-miss of Refs / Part of is named, not read", () => {
  const linked = new Set([1624]);
  test("the fixed form is still a refusal, and is not also named", () => {
    expect(refsLinkedConflicts(linked, "Part of #1624", "o/r").map(c => c.issue)).toEqual([1624]);
    expect(refsNearMisses(linked, "Part of #1624", "o/r")).toEqual([]);
  });

  for (const body of ["This is part of the work on #1624", "Refs the list below: #1624", "see Refs (and #1624)"]) {
    test(`\`${body}\` is not refused, and is named with its line`, () => {
      expect(refsLinkedConflicts(linked, body, "o/r")).toEqual([]);
      const named = refsNearMisses(linked, `intro\n${body}`, "o/r");
      expect(named.map(m => [m.line, m.issue])).toEqual([[2, 1624]]);
      expect(refsNearMissLine(1, named[0]!)).toContain("not read");
    });
  }

  for (const body of ["Fixes #1624 — part of the work", "see refs/heads, closes #1624", "Fixes #1624, refs #3"]) {
    test(`a plain closing line \`${body}\` is not named as a near-miss`, () => {
      expect(refsNearMisses(linked, body, "o/r")).toEqual([]);
    });
  }

  test("an issue GitHub does not link, one in code, and another repository's are not named", () => {
    expect(refsNearMisses(linked, "part of the work on #7", "o/r")).toEqual([]);
    expect(refsNearMisses(linked, "`part of the work on #1624`", "o/r")).toEqual([]);
    expect(refsNearMisses(linked, "part of the work on other/repo#1624", "o/r")).toEqual([]);
  });

  test("named line quotes its line number and says nothing was decided", () => {
    const [m] = refsNearMisses(linked, "x\ny\npart of the work on #1624", "o/r");
    expect(m).toEqual({ line: 3, issue: 1624, text: "part of the work on #1624" });
    expect(refsNearMissLine(9, m!)).toMatch(/line 3.*#1624.*nothing was decided/);
  });
});

describe("#5261: a slice of a multi-slice card does not close the card", () => {
  const TITLE = "SC-149 baseline slice 1 (groups A and B of the PLAN at #3316)";
  const OLD = "Slice 1 (groups A and B of the PLAN at #3316).\n\nFixes #3316\n";

  test("slice 1 (groups A and B of the PLAN at #3316) with Fixes #3316 is refused, naming both ways out", () => {
    const found = sliceClosesParent(new Set([3316]), TITLE, OLD, "o/r");
    expect(found.map(f => f.issue)).toEqual([3316]);
    const msg = sliceMessage(found, 3342);
    expect(msg).toContain("#3316");
    expect(msg).toContain("slice issue");
    expect(msg).toContain("last slice of #3316");
    expect(msg).toContain("Part of #3316");
  });

  test("the same body closing its own slice issue and saying Part of #3316 passes", () => {
    const body = "Slice 1 (groups A and B of the PLAN at #3316).\n\nFixes #5300\nPart of #3316\n";
    expect(sliceClosesParent(new Set([5300]), TITLE, body, "o/r")).toEqual([]);
  });

  test("a bare `slice 1` with no parent number is not read (moved to the successor of #5261)", () => {
    expect(sliceClosesParent(new Set([5300]), "slice 1: the baseline", "Fixes #5300\n", "o/r")).toEqual([]);
  });

  test("`last slice of #3316` with Fixes #3316 passes, and only for the issue it names", () => {
    const body = "Slice 3 (groups E and F of the PLAN at #3316).\n\nThis is the last slice of #3316.\n\nFixes #3316\n";
    expect(sliceClosesParent(new Set([3316]), TITLE, body, "o/r")).toEqual([]);
    expect(sliceClosesParent(new Set([3316, 7]), "part 2 of #3316", "last slice of #7\nFixes #3316\nFixes #7\n", "o/r").map(f => f.issue)).toEqual([3316]);
  });

  test("more phrasings are claims, and prose 'slice 2 of the array' is not (5261)", () => {
    for (const said of ["first slice of #3316", "slice of #3316", "Part 1 of 3 for #3316", "second part of #3316"]) {
      expect(sliceClosesParent(new Set([3316]), "x", `${said}\nFixes #3316\n`, "o/r").map(f => f.issue)).toEqual([3316]);
    }
    expect(sliceClosesParent(new Set([9]), "fix", "The cache keeps slice 2 of the array warm.\nFixes #9\n", "o/r")).toEqual([]);
  });

  test("the final slice closing its card and its slice issue, saying `last slice of #N`, passes (5261)", () => {
    expect(sliceClosesParent(new Set([3316, 5300]), "part 3 of #3316", "last slice of #3316\nFixes #3316\nFixes #5300\n", "o/r")).toEqual([]);
  });

  test("'This PR is the last slice of #N' excuses, as the refusal text invites (5261)", () => {
    for (const said of ["This PR is the last slice of #3316.", "This pull request is the last slice of #3316.", "It's the last slice of #3316.", "## Last slice of #3316", "### This is the last slice of #3316"]) {
      expect(sliceClosesParent(new Set([3316]), "part 3 of #3316", `${said}\n\nFixes #3316\n`, "o/r")).toEqual([]);
    }
    expect(sliceClosesParent(new Set([3316]), "part 3 of #3316", "This PR is not the last slice of #3316.\nFixes #3316\n", "o/r").map(f => f.issue)).toEqual([3316]);
  });

  test("a negation wrapped onto the line above still denies the excuse (5261)", () => {
    for (const body of ["This is not\nthe last slice of #3316.\nFixes #3316\n", "It isn't\n> the last slice of #3316.\nFixes #3316\n"]) {
      expect(sliceClosesParent(new Set([3316]), "part 3 of #3316", body, "o/r").map(f => f.issue)).toEqual([3316]);
    }
    expect(sliceClosesParent(new Set([3316]), "part 3 of #3316", "Part of the plan\nlast slice of #3316\nFixes #3316\n", "o/r")).toEqual([]);
  });

  test("a negated `last slice of #N` (5261) does not excuse the refusal", () => {
    for (const denial of ["This is not the last slice of #3316.", "It isn't the last slice of #3316.", "not last slice of #3316", "This is not a last slice of #3316.", "This is not an ordinary last slice of #3316.", "This isn't a last slice of #3316.", "never the last slice of #3316"]) {
      expect(sliceClosesParent(new Set([3316]), TITLE, `Slice 3 (groups E and F of the PLAN at #3316). ${denial}\n\nFixes #3316\n`, "o/r").map(f => f.issue)).toEqual([3316]);
    }
  });

  test("a body with no slice words and Fixes #N passes as today, and prose with step/part numbers does not read as a slice", () => {
    expect(sliceClosesParent(new Set([9]), "fix the audit", "Fixes #9\n", "o/r")).toEqual([]);
    const prose = "ADR-013 step 4 asks for it; part 2 of the fix is here. Fixes #9\n";
    expect(sliceClaims("fix", prose, "o/r").claims).toEqual([]);
    expect(sliceClosesParent(new Set([9]), "fix", prose, "o/r")).toEqual([]);
  });

  test("part N of #N and step N of #N name the parent; markup and another repository's number do not count", () => {
    expect(sliceClosesParent(new Set([8]), "t", "Part 2 of #8\nFixes #8\n", "o/r").map(f => f.issue)).toEqual([8]);
    expect(sliceClosesParent(new Set([8]), "t", "step 3 of #8\nFixes #8\n", "o/r").map(f => f.issue)).toEqual([8]);
    expect(sliceClosesParent(new Set([8]), "t", "We never write `slice 2 of #8` here.\nFixes #8\n", "o/r")).toEqual([]);
    expect(sliceClosesParent(new Set([8]), "t", "part 2 of other/repo#8\nFixes #8\n", "o/r")).toEqual([]);
    expect(sliceClosesParent(new Set([8]), "slice 2 of #8", "Fixes #8\n", "o/r").map(f => f.issue)).toEqual([8]);
  });
});
