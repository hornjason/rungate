/**
 * CodeQL baseline slice C (#3643): each pattern a js/redos or
 * js/polynomial-redos alert named is fed a long adversarial input and must
 * finish fast, and the rewritten form must read ordinary input the way the old
 * one did. The inputs are the ones the alerts name ("many repetitions of ...").
 */
import { describe, test, expect } from "bun:test";
import { extractCommentBody } from "../hooks/lib/comment-template";
import { hasBracketedSpan, parseFrontmatter, unconsumedAssertion } from "../lib/conformity";
import { readDerivedDeclaration } from "../lib/derived-spec";
import { declaredFiles } from "../lib/issue-file-overlap";
import { titleCall } from "../lib/sc-claim-forms";
import { parseCriteria } from "../lib/spec-evidence";
import { ciJunitOutfile } from "../lib/test-command-positions";
import { ISSUE_SECTIONS, headingFor } from "../lib/issue-shape";
import { alreadyStructured, decideRewrite, leadingFileToken, rationaleOf } from "../scripts/audit-specs";

/** Milliseconds `fn` takes; the budget is one second for inputs the old patterns needed minutes for. */
function took(fn: () => unknown): number {
  const t0 = performance.now();
  fn();
  return performance.now() - t0;
}
const FILES = headingFor(ISSUE_SECTIONS.find((x) => x.id === "files")!);
const BUDGET_MS = 1000;
const N = 60_000;

describe("hooks/lib/comment-template.ts — alert 10", () => {
  test("a quoted body with a backslash run and no closing quote is read fast", () => {
    const cmd = `gh issue comment 1 -b "a${"\\!".repeat(40)}`;
    expect(took(() => extractCommentBody(cmd))).toBeLessThan(BUDGET_MS);
  });
  test("quoted bodies still read, escaped quote included", () => {
    expect(extractCommentBody(`gh issue comment 1 --body "hello world"`)).toBe("hello world");
    expect(extractCommentBody(`gh issue comment 1 -b 'it is'`)).toBe("it is");
    expect(extractCommentBody(`gh issue comment 1 --body "say \\"hi\\" now"`)).toBe(`say \\"hi\\" now`);
  });
  test("an apostrophe inside a double-quoted body stays in the body", () => {
    expect(extractCommentBody(`gh issue comment 5 --body "It's done. REPLACE: x"`)).toBe("It's done. REPLACE: x");
    expect(extractCommentBody(`gh issue comment 5 -b 'say "hi"'`)).toBe('say "hi"');
  });
});

describe("lib/conformity.ts — alerts 2 and 3", () => {
  test("alert 2: a frontmatter value of tabs is read fast", () => {
    // A trailing \r is what made the old line pattern fail late: `.` skips it, `$` cannot match before it.
    const text = `---\nk:${"\t".repeat(N)}\r\n---\n`;
    expect(took(() => parseFrontmatter(text))).toBeLessThan(BUDGET_MS);
  });
  test("frontmatter values still read, trimmed", () => {
    expect(parseFrontmatter("---\ntitle:   A spec  \nx-y: 1\n---\n")).toMatchObject({ title: "A spec", "x-y": "1" });
  });
  test("hasBracketedSpan: a run of closing brackets with no opener is read fast", () => {
    expect(took(() => hasBracketedSpan("]".repeat(N)))).toBeLessThan(BUDGET_MS);
    expect(hasBracketedSpan("]]]x[a]")).toBe(true);
  });
  test("alert 3: a bracket run with no closing bracket is read fast", () => {
    expect(took(() => hasBracketedSpan("[".repeat(N)))).toBeLessThan(BUDGET_MS);
    expect(took(() => unconsumedAssertion(`File contains ${"[".repeat(N)}`))).toBeLessThan(BUDGET_MS);
  });
  test("hasBracketedSpan agrees with /\\[[^\\]]+\\]/ on small cases", () => {
    const re = /\[[^\]]+\]/;
    const alphabet = ["[", "]", "a", " "];
    const all: string[] = [""];
    for (let len = 1; len <= 6; len++) {
      const prev = all.filter((s) => s.length === len - 1);
      for (const s of prev) for (const c of alphabet) all.push(s + c);
    }
    for (const s of all) expect([s, hasBracketedSpan(s)]).toEqual([s, re.test(s)]);
  });
});

describe("lib/derived-spec.ts — alert 1", () => {
  test("an unclosed comment opener repeated is read fast", () => {
    expect(took(() => readDerivedDeclaration("<!--".repeat(N)))).toBeLessThan(BUDGET_MS);
  });
  test("a closed prose declaration is still found", () => {
    const r = readDerivedDeclaration("<!-- note -->\n<!-- AUTO-GENERATED — do not edit -->\n# T\n");
    expect(r.status).toBe("unprotected");
  });
});

describe("lib/issue-file-overlap.ts — alert 60", () => {
  test("a long path-shaped list line is read fast", () => {
    const body = `${FILES}\n\n- a/${"A".repeat(N)}\n`;
    expect(took(() => declaredFiles(body))).toBeLessThan(BUDGET_MS);
  });
  test("paths still need a slash and a short extension after a letter", () => {
    const body = `${FILES}\n\n- \`lib/a.ts\`\n- \`lib/.ts\`\n- \`lib/9.ts\`\n- \`a.ts\`\n- \`lib/x.toolong\`\n`;
    expect(declaredFiles(body)).toEqual(["lib/a.ts"]);
  });
});

describe("lib/sc-claim-forms.ts — alert 11", () => {
  test("a modifier chain of tab-and-dot runs is read fast", () => {
    expect(took(() => titleCall(`it${"\t.0".repeat(40)}x`))).toBeLessThan(BUDGET_MS);
  });
  test("a long run of unclosed modifier calls is read fast", () => {
    expect(took(() => titleCall("it.x(".repeat(N)))).toBeLessThan(BUDGET_MS);
  });
  test("title calls still classify", () => {
    expect(titleCall("test(")).toBe("runs");
    expect(titleCall("it.each([1, 2])  (")).toBe("runs");
    expect(titleCall("describe.skip(")).toBe("never-runs");
    expect(titleCall("test.only (")).toBe("runs");
    expect(titleCall("test.each([[1, (2)]])(")).toBe("runs");
  });
});

describe("lib/spec-evidence.ts — alerts 4 and 5", () => {
  test("a criterion line and annotation line of tabs are read fast", () => {
    const content = `- [ ] A-0:${"\t".repeat(N)}x\r\n  proved-by:${"\t".repeat(N)}x\r\n`;
    expect(took(() => parseCriteria(content))).toBeLessThan(BUDGET_MS);
  });
  test("CRLF criterion lines parse, empty statement included", () => {
    expect(parseCriteria("- [x] SC-1: does a thing\r\n")[0]?.id).toBe("SC-1");
    expect(parseCriteria("- [x] SC-7:\r\n  needs: test\r\n")[0]?.id).toBe("SC-7");
  });
  test("a criterion and its annotation still parse", () => {
    const c = parseCriteria("- [x] SC-12:   states a thing\n  proved-by: run 2026-12-01 bun test\n");
    expect(c[0]?.text).toContain("states a thing");
  });
});

describe("lib/test-command-positions.ts — alert 16", () => {
  test("the junit outfile keeps its literal expression", () => {
    expect(ciJunitOutfile("-2")).toBe("${{ runner.temp }}/rungate-junit-2.xml");
  });
});

describe("scripts/audit-specs.ts — alerts 6, 7 and 8", () => {
  test("dots, tabs and brackets in a statement are read fast", () => {
    for (const s of [".".repeat(N), "\t".repeat(N), "[".repeat(N)]) {
      expect(took(() => alreadyStructured(s))).toBeLessThan(BUDGET_MS);
      expect(took(() => decideRewrite(s, null))).toBeLessThan(BUDGET_MS);
    }
  });
  test("a statement of tabs before a dash that has no text after it is read fast", () => {
    expect(took(() => rationaleOf(`${"\t".repeat(N)}—\t\n`))).toBeLessThan(BUDGET_MS);
    expect(took(() => leadingFileToken(".".repeat(N)))).toBeLessThan(BUDGET_MS);
  });
  test("the rationale is the text after the first spaced dash, and a file token needs a . or /", () => {
    expect(rationaleOf("lib/a.ts exists — because it must")).toBe("because it must");
    expect(rationaleOf("no dash here")).toBeNull();
    expect(rationaleOf("a—b — c")).toBe("c");
    expect(leadingFileToken("lib/a.ts exists")).toBe("lib/a.ts");
    expect(leadingFileToken("word exists")).toBeNull();
  });
  test("a leading file token and a bracket list still make a statement structured", () => {
    expect(alreadyStructured("lib/a.ts contains [x]")).toBe(true);
    expect(alreadyStructured("lib/a.ts exists")).toBe(false);
    expect(alreadyStructured("prose [x] only")).toBe(false);
  });
});
