/**
 * Covers SC-1946 (RULE-LIFECYCLE-AND-CONTEXT-BUDGET-SPEC.md), #4749.
 *
 * "Running scaffold twice over the golden fixture produces byte-identical rules
 * directories." Re-scaffolding is how a consumer takes a harness update, so a
 * rules folder that came out different on a second run would read as churn in
 * every update and hide a real rule change inside it.
 *
 * "Twice" is read both ways, because each can break alone: a clock or temp path
 * in a rule breaks two fresh scaffolds; a rewrite of an unchanged rule breaks a
 * scaffold over an already-scaffolded tree. Only `.claude/rules` is compared, as
 * the criterion says. The scaffold is the real `scripts/scaffold-project.ts
 * --fix`, run on committed copies of the golden fixture.
 *
 * The control case comes first: two empty folders are byte-identical, so every
 * scaffold must exit zero and write a populated rules folder before any
 * comparison counts.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { commitFixture, initFixtureRepo } from "./helpers/git-fixture";

const ROOT = join(import.meta.dir, "..");
const FIXTURE = join(import.meta.dir, "fixtures", "golden-project");
const SCAFFOLD = join(ROOT, "scripts", "scaffold-project.ts");
const scratch = mkdtempSync(join(tmpdir(), "rg-4749-rules-idempotent-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** `scaffold-project.ts <root> --fix`, offline, asserted to exit 0. */
function scaffoldFix(root: string): void {
  const r = spawnSync("bun", [SCAFFOLD, root, "--fix"], {
    cwd: root,
    encoding: "utf-8",
    timeout: 120_000,
    env: { ...process.env, GITHUB_TOKEN: "", GH_TOKEN: "", GITHUB_API_URL: "http://127.0.0.1:1" },
  });
  expect(r.status, `scaffold of ${root} exited ${r.status}:\n${r.stderr}`).toBe(0);
}

/** A committed copy of the golden fixture, scaffolded once. */
function freshScaffold(name: string): string {
  const root = join(scratch, name);
  cpSync(FIXTURE, root, { recursive: true });
  initFixtureRepo(root);
  commitFixture(root, "init fixture consumer");
  scaffoldFix(root);
  return root;
}

/** Every file under `<root>/.claude/rules`, relative path -> bytes (hex, so a diff prints). */
function rulesTree(root: string): Map<string, string> {
  const base = join(root, ".claude", "rules");
  const out = new Map<string, string>();
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else out.set(p.slice(base.length + 1), readFileSync(p).toString("hex"));
    }
  };
  if (existsSync(base)) walk(base);
  return out;
}

function expectSameTree(a: Map<string, string>, b: Map<string, string>, what: string): void {
  expect([...a.keys()], `${what}: the two folders hold different file names`).toEqual([...b.keys()]);
  const differing = [...a.keys()].filter(k => a.get(k) !== b.get(k));
  expect(differing, `${what}: these rule files differ in bytes`).toEqual([]);
}

let first = "";
let second = "";
let firstBefore = new Map<string, string>();

beforeAll(() => {
  first = freshScaffold("first");
  second = freshScaffold("second");
  firstBefore = rulesTree(first);
}, 300_000);

describe("SC-1946: scaffolding the golden fixture twice is byte-identical", () => {
  test("control: each scaffold exits zero and writes a populated rules folder", () => {
    // Exit zero is asserted inside scaffoldFix; a non-empty folder is asserted
    // here, because two empty folders would pass every comparison below.
    for (const [name, tree] of [["first", firstBefore], ["second", rulesTree(second)]] as const) {
      expect(tree.size, `the ${name} scaffold wrote no rule files, so a comparison would prove nothing`).toBeGreaterThanOrEqual(5);
      for (const [file, hex] of tree) {
        expect(hex.length, `${file} in the ${name} scaffold is empty`).toBeGreaterThan(0);
      }
    }
  });

  test("two fresh scaffolds of the golden fixture write byte-identical rules folders", () => {
    expectSameTree(firstBefore, rulesTree(second), "two fresh scaffolds");
  });

  test("a second scaffold over an already scaffolded tree leaves the rules folder unchanged", () => {
    scaffoldFix(first);
    expectSameTree(firstBefore, rulesTree(first), "a second scaffold");
  }, 120_000);
});
