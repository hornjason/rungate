/**
 * Covers #3369: a pull request that adds or changes a file under `docs/adr/`
 * cannot merge without Jason's review. Merging an ADR is his (AGENTS.md rule 9,
 * step 2), and until now only a brief line kept an agent from doing it.
 *
 * The mechanism is `.github/CODEOWNERS` with `/docs/adr/ @hornjason`, plus the
 * branch-protection setting "Require review from Code Owners" on `main`
 * (Jason's setting, applied after this merges). This test holds the first
 * half: the line exists and covers `docs/adr/`. It reads the file the way
 * GitHub does (last matching pattern wins, `#` starts a comment), so a line
 * that is commented out, or overridden by a later empty-owner line, fails.
 *
 * It refuses on a missing or empty file rather than finding nothing and
 * agreeing: zero rules owning zero paths must not pass (checks-must-be-able-to-fail).
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const FILE = join(import.meta.dir, "..", ".github", "CODEOWNERS");

type Rule = { pattern: string; owners: string[] };

function parseCodeowners(text: string): Rule[] {
  const rules: Rule[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.replace(/(^|\s)#.*$/, "").trim();
    if (!line) continue;
    const [pattern, ...owners] = line.split(/\s+/);
    rules.push({ pattern, owners });
  }
  return rules;
}

/** Owners of a repo-relative file: the LAST rule whose pattern covers it. */
function ownersOf(rules: Rule[], file: string): string[] {
  let owners: string[] = [];
  for (const { pattern, owners: o } of rules) {
    // This matcher models literal paths and trailing-slash directories only.
    // A glob could override /docs/adr/ in a way it cannot see, so refuse
    // rather than answer: an unmodelled pattern is UNMEASURED, not "no owner".
    if (/[*?!\[\\]/.test(pattern)) throw new Error(`unmodelled CODEOWNERS pattern: ${pattern}`);
    // gitignore semantics: a trailing slash means directories only; a pattern
    // with a leading or a middle slash is anchored at the root; any other
    // pattern is a single name that matches at any depth.
    const dirOnly = pattern.endsWith("/");
    const body = pattern.replace(/^\//, "").replace(/\/$/, "");
    const anchored = pattern.startsWith("/") || body.includes("/");
    let covers: boolean;
    if (anchored) {
      covers = file.startsWith(`${body}/`) || (!dirOnly && file === body);
    } else {
      const segs = file.split("/");
      covers = segs.slice(0, dirOnly ? -1 : undefined).includes(body);
    }
    if (covers) owners = o;
  }
  return owners;
}

describe("CODEOWNERS covers docs/adr/ (#3369)", () => {
  test("the file exists and holds at least one rule", () => {
    expect(existsSync(FILE)).toBe(true);
    expect(parseCodeowners(readFileSync(FILE, "utf8")).length).toBeGreaterThan(0);
  });

  test("every file under docs/adr/ is owned by @hornjason", () => {
    const rules = parseCodeowners(readFileSync(FILE, "utf8"));
    for (const f of [
      "docs/adr/TEMPLATE.md",
      "docs/adr/ADR-035-example.md",
      "docs/adr/nested/new.md",
    ]) {
      expect(ownersOf(rules, f)).toEqual(["@hornjason"]);
    }
  });

  test("a file outside docs/adr/ is not owned, so other PRs are unaffected", () => {
    const rules = parseCodeowners(readFileSync(FILE, "utf8"));
    expect(ownersOf(rules, "lib/create-sc.ts")).toEqual([]);
    expect(ownersOf(rules, "docs/guides/RELEASING.md")).toEqual([]);
  });

  test("the reader itself can fail: a commented-out or overridden line owns nothing", () => {
    const commented = parseCodeowners("# /docs/adr/ @hornjason\n");
    expect(ownersOf(commented, "docs/adr/TEMPLATE.md")).toEqual([]);
    const overridden = parseCodeowners("/docs/adr/ @hornjason\n/docs/adr/\n");
    expect(ownersOf(overridden, "docs/adr/TEMPLATE.md")).toEqual([]);
  });

  test("an unanchored or slashless override is read the way GitHub reads it", () => {
    const deep = parseCodeowners("/docs/adr/ @hornjason\nadr/ @someone-else\n");
    expect(ownersOf(deep, "docs/adr/TEMPLATE.md")).toEqual(["@someone-else"]);
    const noSlash = parseCodeowners("/docs/adr/ @hornjason\ndocs/adr @someone-else\n");
    expect(ownersOf(noSlash, "docs/adr/TEMPLATE.md")).toEqual(["@someone-else"]);
  });

  test("a glob override is refused, not read as 'no override'", () => {
    const globbed = parseCodeowners("/docs/adr/ @hornjason\n*.md @someone-else\n");
    expect(() => ownersOf(globbed, "docs/adr/TEMPLATE.md")).toThrow(/unmodelled/);
  });
});
