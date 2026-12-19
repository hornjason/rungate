/**
 * The `followups` rule and `readOrigin` read the `Cannot be a comment:` line for a runway card's origin (#4898).
 * It serves no criterion: it is lane goal 2, step 2.4 (the 7-day hold), whose number is this reader's share.
 * Every fixture is fictional text in its source's shape; every number is built from one base `B` at run time.
 * No case makes a network call.
 */

import { describe, expect, test } from "bun:test";

import { classify, readCloses, readOrigin, resolveWindow, REVIEW_BUCKET, slimIssue, type RestIssue } from "../lib/follow-up-reading";

const B = 920_000;
const NOW = new Date("2026-12-19T12:00:00Z");
const WINDOW = resolveWindow("2026-12-12", "2026-12-19", NOW) as Exclude<ReturnType<typeof resolveWindow>, { error: string }>;

const line = (l: string, lead = ""): string => `Cannot be a comment: out-of-pr-diff. ${l}\n\n${lead}`;
const mk = (number: number, title: string, text: string): RestIssue => ({
  number,
  title,
  body: text,
  user: { login: "someone" },
  labels: [],
  created_at: "2026-12-01T00:00:00Z",
  closed_at: "2026-12-15T00:00:00Z",
});
const read = (text: string, title = "a gap", marks?: Map<number, boolean>) => readCloses([mk(B + 500, title, text)], WINDOW, ["Someone"], marks).rows[0]!;
const P = B + 1;

/** One fixture per shape of the card: the line's words, a lead, and the title. */
const EIGHT: [string, string, string, string][] = [
  ["d, own sentence", line(`PR #${P} changed the router and did not touch either test file. Its body lists the two files as a follow-up.`), "a gap", ""],
  ["d, after a parenthesis", line(`PR #${P} (#${B + 9}) shortened its own remedy and recorded the case as a follow-up, and no open pull request touches the file.`), "a gap", ""],
  ["b, the next sentence", line(`The sweep is merged code (#${B + 9}, PR #${P}). The PR's Follow-ups say "Not checked", and no open pull request names the file.`), "a gap", ""],
  ["b, in a parenthesis", line(`#${B + 9} (PR #${P}) left this case out on purpose (its item 6, and the PR's Follow-ups).`), "a gap", ""],
  ["a, with own", line(`The router is merged code. PR #${P}'s own Follow-ups name this change, and the cost lands on every run.`), "a gap", ""],
  ["a, a criterion card", line(`The section is merged code. PR #${P}'s Follow-ups and two of its threads named this gap.`), "a gap", "Serves SC-9001 and says so."],
  ["b, its follow-ups", line(`PR #${P} (#${B + 9}) is merged and its follow-ups name this row. No open pull request changes the file.`), "a gap", ""],
  ["b, backticked under its", line(`The cases are on main. PR #${P} named this case in its \`## Follow-ups\` ("takes 5 s"). No issue carries it.`), "a gap", ""],
];

describe("1: each shape on the origin line reads Review split / PR follow-up by followups", () => {
  for (const [name, text, title, lead] of EIGHT) {
    test(name, () => {
      const r = read(text + lead, title);
      expect(r.bucket).toBe(REVIEW_BUCKET);
      expect(r.rule).toBe("Review:followups");
    });
  }
});

describe("2: the origin read uses the same shapes", () => {
  for (const [name, text, title, lead] of EIGHT) {
    test(name, () => {
      expect(readOrigin({ title, body: text + lead })).toEqual({ kind: "followups", pr: P });
      const a = read(text + lead, title, new Map([[B + 500, true]]));
      expect(a).toMatchObject({ origin: "runway", sourcePr: P });
      const b = read(text + lead, title, new Map([[B + 500, false]]));
      expect(b).toMatchObject({ origin: "own", sourcePr: P });
    });
  }
  test("under Follow-ups, with a clause between the number and under", () => {
    const t = line(`PR #${P} (#${B + 9}) is merged and lists this gap, among others, under Follow-ups.`);
    expect(readOrigin({ title: "a gap", body: t })).toEqual({ kind: "followups", pr: P });
    expect(read(t).rule).toBe("Review:followups");
  });
});

describe("3: guards", () => {
  test("a line with no pull request stays where it was", () => {
    const t = line("`test/x.test.ts:129` pins three files, \"tracked as a follow-up\", and no issue tracks them.", "Serves SC-9001.");
    expect(read(t)).toMatchObject({ bucket: "Goal criterion" });
    expect(readOrigin({ title: "a gap", body: t }).kind).toBe("misread");
  });
  test("a denial after the Follow-ups word is no shape", () => {
    const t = line(`PR #${P}'s Follow-ups list other gaps, not this one.`);
    expect(read(t).bucket).not.toBe(REVIEW_BUCKET);
    const t2 = line(`PR #${P} is merged and its Follow-ups name other gaps, not this one.`);
    expect(read(t2).bucket).not.toBe(REVIEW_BUCKET);
  });
  test("a Release Source line wins over a shape on the line", () => {
    const t = `Source: Release\n\n${line(`PR #${P}'s Follow-ups name this gap.`)}`;
    expect(read(t, "a gap").bucket).toBe("Release");
  });
  test("a body shape below the lead, with a line that names none, stays put", () => {
    const t = line("The code is merged and no open pull request names it.", `${"x ".repeat(800)}\nPR #${P}'s Follow-ups name this gap.`);
    expect(read(t).bucket).not.toBe(REVIEW_BUCKET);
    const t2 = line("The code is merged and no open pull request names it.", "Evidence: PR #" + P + " lists it as a follow-up in its Follow-ups.");
    expect(readOrigin({ title: "a gap", body: t2 }).kind).toBe("misread");
  });
  test("a shape inside the lead, with a line that names none, stays put (the rule reads the line only)", () => {
    const t = line("The code is merged and no open pull request names it.", `PR #${P} is merged and its Follow-ups name this gap.`);
    expect(read(t).rule).not.toBe("Review:followups");
  });
  test("the singular follow-up is no shape for its / under (the issue names the plural)", () => {
    for (const l of [`PR #${P} is open; its follow-up is #${B + 9}.`, `PR #${P} is open. The cost is under follow-up review.`]) {
      expect(read(line(l)).bucket).not.toBe(REVIEW_BUCKET);
      expect(readOrigin({ title: "a gap", body: line(l) }).kind).toBe("misread");
    }
  });
  test("split from PR #N stays split", () => {
    const t = line(`This card is split from PR #${P}, whose Follow-ups name this gap.`);
    expect(readOrigin({ title: "a gap", body: t })).toEqual({ kind: "split", pr: P });
  });
  test("the line is read as a whole, so a shape never needs its PR in the same sentence", () => {
    const t = line(`PR #${P} changed it. Nothing else. Its body lists the files as a follow-up.`);
    expect(classify(slimIssue(mk(B + 501, "a gap", t)), ["Someone"]).rule).toBe("Review:followups");
  });
});
