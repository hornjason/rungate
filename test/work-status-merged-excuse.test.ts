// #4539: work-status reads a merged pull request that says `does not complete <id>`
// as EXCUSED, the same exact words closing-references reads, not as a tick owed.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "fs";
import { join } from "path";
import { mergedAuthor, mergedCriterionLines, mergedCriterionReadings, type MergedPullRequest } from "../lib/work-status";

const criteria = { ids: ["SC-2", "SC-21"], unticked: ["SC-2", "SC-21"] };

function pr(number: number, body: string | undefined, id = "SC-2"): MergedPullRequest {
  return {
    number,
    title: "p",
    ...(body === undefined ? {} : { body }),
    closesTruncated: false,
    closes: [{ number: number * 10, title: "t", body: `Serves ${id}` }],
  };
}

const kinds = (p: MergedPullRequest, c = criteria) => mergedCriterionReadings([p], c).map(r => r.kind);

describe("mergedCriterionReadings — an excused id is not a tick owed (#4539)", () => {
  test("the exact words excuse that id; a body excusing another id leaves SC-2 UNTICKED", () => {
    expect(kinds(pr(1, "This PR does not complete SC-2."))).toEqual(["EXCUSED"]);
    expect(kinds(pr(2, "This PR does not complete SC-21."))).toEqual(["UNTICKED"]);
  });

  test("a body with no excuse, and a pull request with no body, read UNTICKED", () => {
    expect(kinds(pr(3, "closes the issue"))).toEqual(["UNTICKED"]);
    expect(kinds(pr(4, undefined))).toEqual(["UNTICKED"]);
  });

  test("looser words excuse nothing", () => {
    expect(kinds(pr(5, "does not fully complete SC-2"))).toEqual(["UNTICKED"]);
    expect(kinds(pr(6, "does not complete SC-21"))).toEqual(["UNTICKED"]);
  });

  test("a ticked id stays NOT OWED whatever the body says", () => {
    expect(kinds(pr(7, "does not complete SC-2"), { ids: ["SC-2"], unticked: [] })).toEqual(["NOT OWED"]);
  });
});

describe("mergedCriterionLines — excused ids are counted apart and named (#4539)", () => {
  const lines = mergedCriterionLines([pr(8, "does not complete SC-2"), pr(9, "nothing", "SC-21")], criteria, 24);
  const text = lines.join("\n");

  test("the verdict line counts them apart and the UNTICKED count leaves them out", () => {
    expect(lines[0]).toContain(`1 reading(s) name a criterion whose box is still UNTICKED`);
    expect(lines[0]).toContain(`1 excused by the pull request's own "does not complete <id>"`);
  });

  test("one line names them, and no tick-it line is printed for one", () => {
    expect(text).toContain("excused, not owed a tick here: PR #8 SC-2");
    expect(text).not.toContain("sync-sc-status --only SC-2)");
    expect(text).toContain("sync-sc-status --only SC-21)");
  });
});

describe("scripts/work-status.ts hands the pull request's body to the reading (#4539)", () => {
  test("the merged search asks for body and passes it on", () => {
    const src = readFileSync(join(import.meta.dir, "..", "scripts", "work-status.ts"), "utf-8");
    expect(src).toMatch(/nodes\{\.\.\. on PullRequest\{number title body\b/);
    expect(src).toContain("body: n.body");
  });
});

describe("the account whose merges the row judges is board.pipelineAccount (#5151)", () => {
  test("a configured account is the author searched, trimmed", () => {
    expect(mergedAuthor("ops-fixture")).toBe("ops-fixture");
    expect(mergedAuthor("  ops-fixture ")).toBe("ops-fixture");
  });

  test("a value that is not one GitHub login is refused, so it cannot add search qualifiers", () => {
    for (const bad of ["x repo:other/y", "a b", "-lead", "trail-", "x;y"]) {
      expect(() => mergedAuthor(bad), bad).toThrow(/board\.pipelineAccount is .*must be a GitHub login/);
    }
    expect(mergedAuthor("ops-fixture[bot]")).toBe("ops-fixture[bot]");
  });

  test("an unset or blank account refuses, naming the key, and builds in no login", () => {
    for (const unset of [null, undefined, "", "  "]) {
      expect(() => mergedAuthor(unset), String(unset)).toThrow(/board\.pipelineAccount is not set/);
    }
  });

  test("scripts/work-status.ts reads the account from config and no longer carries a login", () => {
    const src = readFileSync(join(import.meta.dir, "..", "scripts", "work-status.ts"), "utf-8");
    expect(src).toContain("mergedAuthor(readPipelineAccountStrict(ROOT))");
    expect(src).toContain("author:${author}");
    expect(readFileSync(join(import.meta.dir, "..", "lib", "work-status.ts"), "utf-8")).not.toContain('"rungate-bot"');
  });
});
