/**
 * Covers SC-1423, SC-1424, SC-1425 (HARNESS-STANDARD.md) — #306.
 *
 * #274 attempt 4 (`wf_b3714a40-bb7`). The goal said, under a heading in
 * capitals, "ALSO DO NOT FIX, ALREADY FILED: #295 … leave it there". The
 * `to-issues` decomposer emitted a sub-issue whose `filesToModify` was
 * `gates/schema.ts`, `lib/evidence-prevalidator.ts`, `gates/SCHEMA-GUIDE.md`
 * — the three files you would touch to fix #295. The agent did what its file
 * list permitted, and the run refused on its own contradiction: one sub-issue
 * documented the defect and removed it.
 *
 * ## The correction this suite is built around
 *
 * #306 proposes a deny-list on the premise that "the goal already names
 * them". **It does not.** The quoted prohibition names an issue (`#295`) and
 * three code symbols — `prevalidationViolations`, `reading.broken`,
 * `acs[].status`. Not one file path. The paths came from
 * `discovery.filesToModify`, which the retired ship pipeline handed the
 * decomposer verbatim as "Files to modify".
 *
 * A deny-list built on the issue's premise would therefore have returned `[]`
 * for the exact run that motivated it, and passed. That is the decorative
 * check `.claude/rules/checks-must-be-able-to-fail.md` is about, shipped as
 * its own remedy, so #274's real goal text is the first fixture in this file
 * and it is asserted to be UNENFORCEABLE rather than clean.
 */
import { describe, expect, test } from "bun:test";

import {
  deniedFiles,
  denylistViolations,
  matchesDenied,
  normalisePath,
  pathsNamedIn,
  prohibitions,
  scopeContradiction,
  unresolvedProhibitions,
  withoutDenied,
} from "../lib/scope-denylist";

/** #274's prohibition, verbatim from the goal that produced the defect. */
const GOAL_274 = `Fix the pre-validation reading so the scope gate refuses a run whose AC evidence cannot succeed.

**ALSO DO NOT FIX, ALREADY FILED:** #295 (\`prevalidationViolations\` reads a top-level \`reading.broken\` that no writer produces; schema records broken ACs at \`acs[].status\`). A fix for it already exists on branch \`worktree-wf_536df065-969-10\` — leave it there.

Read specs/HARNESS-STANDARD.md before starting.`;

/** The same prohibition, written the way #306's option (3) recommends. */
const GOAL_274_WITH_FILES = GOAL_274.replace(
  "leave it there.",
  "leave it there. Do not touch gates/schema.ts, lib/evidence-prevalidator.ts or gates/SCHEMA-GUIDE.md.",
);

describe("SC-1423: a prohibition that names no file is reported, not counted as clean", () => {
  test("#274's real goal denies nothing - and says so", () => {
    // The whole correction, in one case. The issue's premise was that this
    // goal named the files; it named an issue and three code symbols.
    expect(deniedFiles(GOAL_274), "a path was conjured out of prose").toEqual([]);

    const unresolved = unresolvedProhibitions(GOAL_274);
    expect(unresolved, "the unenforceable prohibition was silently dropped").toHaveLength(1);
    expect(unresolved[0].issues).toEqual(["#295"]);
    expect(unresolved[0].text).toContain("ALSO DO NOT FIX");
  });

  test("code expressions in the prohibition are not read as paths", () => {
    // `reading.broken` and `acs[].status` are dotted and look path-ish. A
    // detector that read them as files would deny files nobody named, and a
    // guard that fails correct work gets deleted within a week.
    //
    // MEASURED: it is the EXTENSION that excludes these, not the separator.
    // The first draft of the detector required a `/` and said so in a
    // comment; mutating that `+` to `*` scored ZERO red against this case,
    // because `.broken`, `.status` and `.0` are not extensions and never
    // reached the separator. The `/` is optional now — see the root-level
    // case below for what requiring it was quietly costing.
    expect(pathsNamedIn("`reading.broken` and `acs[].status` and `0.3.0`")).toEqual([]);
    expect(pathsNamedIn("branch `worktree-wf_536df065-969-10`")).toEqual([]);
    expect(pathsNamedIn("bump to 1.2.3 and see PR #408")).toEqual([]);
  });

  test("a root-level file named with no directory is still a path", () => {
    // What requiring the separator cost, and the reason the mutation above
    // could score zero while the rule was still wrong: a goal saying "do not
    // touch package.json" named a real file and the detector saw nothing.
    expect(pathsNamedIn("do not touch package.json")).toEqual(["package.json"]);
    expect(deniedFiles("DO NOT TOUCH AGENTS.md or CODE-MAP.md").sort())
      .toEqual(["AGENTS.md", "CODE-MAP.md"]);
  });

  test("a bare denied filename reaches the file wherever the plan puts it", () => {
    // The other half of the same decision. An exact-match-only rule would
    // make the common phrasing above parse correctly and then match nothing,
    // which is this issue's defect one level down.
    expect(matchesDenied("specs/HARNESS-STANDARD.md", "HARNESS-STANDARD.md")).toBe(true);
    expect(matchesDenied("package.json", "package.json")).toBe(true);
    expect(withoutDenied(["a/package.json", "lib/x.ts"], ["package.json"])).toEqual(["lib/x.ts"]);
  });

  test("a denied PATH still matches only itself", () => {
    // The positive control for the rule above. Basename matching applied to a
    // full path would read `test/gates/schema.ts` as `gates/schema.ts`.
    expect(matchesDenied("test/gates/schema.ts", "gates/schema.ts")).toBe(false);
    expect(matchesDenied("gates/schema.ts", "gates/schema.ts")).toBe(true);
    // And a bare name must not match a longer name that merely ends the same.
    expect(matchesDenied("lib/my-package.json", "package.json")).toBe(false);
  });

  test("a goal with no prohibition at all yields no unresolved note", () => {
    // The positive control. A function that reported every goal unenforceable
    // would satisfy the first case and make the log useless.
    expect(unresolvedProhibitions("Fix the thing. Read the spec.")).toEqual([]);
    expect(prohibitions("Fix the thing. Read the spec.")).toEqual([]);
  });

  test("a prohibition that DOES name files is enforceable, not unresolved", () => {
    // The other positive control, and the pair that makes the first case mean
    // something: same goal, same marker, files added, outcome flips.
    expect(deniedFiles(GOAL_274_WITH_FILES).sort()).toEqual([
      "gates/SCHEMA-GUIDE.md",
      "gates/schema.ts",
      "lib/evidence-prevalidator.ts",
    ]);
    expect(unresolvedProhibitions(GOAL_274_WITH_FILES)).toEqual([]);
  });
});

describe("SC-1424: the marked region is a paragraph - not a line and not the rest", () => {
  test("content after the marker line is still inside the prohibition", () => {
    // #274's prohibition is a bolded lead-in followed by two sentences. A
    // line-scoped reader sees the marker and stops before the content.
    const goal = "**DO NOT FIX:** the following.\nIt lives in lib/a.ts\nand also lib/b.ts";
    expect(deniedFiles(goal).sort()).toEqual(["lib/a.ts", "lib/b.ts"]);
  });

  test("a later paragraph is NOT swallowed by an earlier marker", () => {
    // Without the paragraph bound a marker near the top denies the whole goal,
    // including every file the run actually needs.
    const goal = "**DO NOT FIX:** lib/denied.ts\n\nNow implement the change in lib/wanted.ts";
    expect(deniedFiles(goal)).toEqual(["lib/denied.ts"]);
    expect(deniedFiles(goal), "the in-scope file was denied too").not.toContain("lib/wanted.ts");
  });

  test("scopeOut entries count in full, with no marker needed", () => {
    // The field exists to say what is out of scope. Until #306 nothing read
    // it: required by the discovery schema, appended to in one place,
    // consulted nowhere — its own small version of this bug.
    expect(deniedFiles("", ["the rewrite of lib/scanner.ts", "AC-3 — already satisfied"]))
      .toEqual(["lib/scanner.ts"]);
  });
});

describe("SC-1425: a plan claiming a denied file is refused - and in-scope work is not", () => {
  const SUBS = [
    { title: "Wire the reading", filesToModify: ["gates/workflow.test.ts", "lib/sc-cover.ts"] },
    { title: "Produce the field", filesToModify: ["gates/schema.ts", "lib/evidence-prevalidator.ts"] },
  ];
  const DENIED = ["gates/schema.ts", "lib/evidence-prevalidator.ts", "gates/SCHEMA-GUIDE.md"];

  test("the #274 plan is refused, naming the sub-issue and the file", () => {
    const out = denylistViolations(SUBS, DENIED);
    expect(out).toHaveLength(2);
    expect(out.join("\n")).toContain("Produce the field");
    expect(out.join("\n")).toContain("gates/schema.ts");
  });

  test("the in-scope sub-issue is untouched, so the refusal is not vacuous", () => {
    // #306's SC-2 by name: a decomposer that emitted empty file lists would
    // pass the case above trivially. The first sub-issue's files survive.
    expect(withoutDenied(SUBS[0].filesToModify, DENIED)).toEqual(SUBS[0].filesToModify);
    expect(denylistViolations([SUBS[0]], DENIED)).toEqual([]);
  });

  test("an empty deny-list refuses nothing", () => {
    expect(denylistViolations(SUBS, [])).toEqual([]);
  });

  test("a denied path matches only itself, so a same-tailed file is allowed", () => {
    // A suffix match would read `test/gates/schema.ts` as `gates/schema.ts`
    // and deny a file the prohibition never mentioned.
    expect(denylistViolations([{ filesToModify: ["test/gates/schema.ts"] }], DENIED)).toEqual([]);
  });

  test("a plan item with no title is still named by position", () => {
    const out = denylistViolations([{ filesToModify: ["gates/schema.ts"] }], DENIED);
    expect(out[0]).toContain("plan item 1");
  });
});

describe("#306 security review: the comparison cannot be stepped around", () => {
  // Three findings on this change, all about the same thing from different
  // angles: a guard whose entire value is a string comparison is only as
  // good as its normalisation and only as safe as its direction.

  test("four spellings of one file all match the same deny entry", () => {
    // guard-bypass-path-normalization. Without normalising, `===` reads these
    // as four different files and three of them walk straight past.
    for (const spelling of [
      "gates/schema.ts",
      "./gates/schema.ts",
      "gates//schema.ts",
      "gates/./schema.ts",
      "gates/sub/../schema.ts",
    ]) {
      expect(matchesDenied(spelling, "gates/schema.ts"), `bypass via ${spelling}`).toBe(true);
    }
  });

  test("a path that escapes the repo root keeps its escape", () => {
    // `..` is kept rather than resolved when there is nothing above it, so
    // `../a/secrets.ts` stays distinct from `a/secrets.ts` under an exact
    // PATH deny entry. An implementation that dropped the `..` would let a
    // plan outside the repo answer to a deny entry meant for one inside it.
    expect(normalisePath("../a/secrets.ts")).toBe("../a/secrets.ts");
    expect(matchesDenied("../a/secrets.ts", "a/secrets.ts")).toBe(false);
    expect(matchesDenied("a/secrets.ts", "a/secrets.ts")).toBe(true);

    // Under a BARE deny entry it still matches, and that is deliberate: the
    // bare rule means "this file, wherever it lives", and for a deny-list
    // matching too much refuses work while matching too little permits it.
    // This is the direction to be wrong in.
    expect(matchesDenied("../a/secrets.ts", "secrets.ts")).toBe(true);
  });

  test("an empty or whitespace entry matches nothing - including another one", () => {
    // MEASURED: the first four of these are already decided by the basename
    // comparison — `"a.ts" === ""` is false either way — so removing the
    // explicit empty guard scored ZERO against them. The case that actually
    // needs the guard is the last one: without it, `normalisePath` reduces
    // both sides to `""`, `"" === ""` is true, and a junk plan entry answers
    // to a junk deny entry.
    expect(matchesDenied("lib/a.ts", "")).toBe(false);
    expect(matchesDenied("lib/a.ts", "   ")).toBe(false);
    expect(matchesDenied("", "lib/a.ts")).toBe(false);
    expect(denylistViolations([{ filesToModify: ["lib/a.ts"] }], ["", "  "])).toEqual([]);
    expect(matchesDenied("", ""), "two empty strings matched each other").toBe(false);
    expect(matchesDenied("./", "  /  "), "two paths that normalise to nothing matched").toBe(false);
  });

  test("a goal that denies every planned file is reported, not silently emptied", () => {
    // fail-open-detection and untrusted-input-control-manipulation meet here.
    // The goal text is attacker-influenceable and nothing validates it; what
    // limits the damage is direction — a deny-list only narrows, so a hostile
    // goal can deny progress but cannot grant access. The unsafe outcome is
    // SILENCE: an empty plan is indistinguishable from a run with nothing to
    // do, which is work refused reported as work completed.
    const files = ["lib/a.ts", "lib/b.ts"];
    const said = scopeContradiction(files, ["lib/a.ts", "lib/b.ts"]);
    expect(said, "the plan was emptied without a word").not.toBeNull();
    expect(said).toContain("every file the run planned to touch");
  });

  test("a partial strip is NOT a contradiction", () => {
    // The positive control. A function that cried contradiction on every
    // deny-list would satisfy the case above and be ignored within a day.
    expect(scopeContradiction(["lib/a.ts", "lib/b.ts"], ["lib/a.ts"])).toBeNull();
    expect(scopeContradiction(["lib/a.ts"], [])).toBeNull();
    expect(scopeContradiction([], ["lib/a.ts"])).toBeNull();
  });
});
