/**
 * Covers SC-280 (AGENTS-MD-TEMPLATE-SPEC.md): a spec split into single-intent
 * files reaches an agent as ONE routing entry for its folder, not one row per
 * member file (#4844).
 *
 * The routing table is read the way `scaffold-spec-scan-duplication.test.ts`
 * reads it: through `generateAgentsMdContent`, the scaffold entry point, which
 * writes `.claude/rules/specs-routing.md` into a temp root. A "common parent"
 * is a folder under `specs/`; its `INDEX.md` describes the folder and is not a
 * member, as `scanSpecs` has it.
 *
 * A scan that listed every member file would keep the rest of the suite green;
 * the cases below fail it (one entry per member: the folder-row case, the
 * count case and the repository case all go red).
 *
 * Not run here: the committed `.claude/rules/specs-routing.md`. The repository
 * case reads `scanSpecs`, which writes nothing.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join, resolve } from "path";

import { generateAgentsMdContent } from "../lib/scaffold/steps";
import { scanSpecs } from "../lib/scanner";

let root = "";

function spec(dir: string, name: string, frontmatter: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name), `---\n${frontmatter}\n---\n\n# ${name}\n`, "utf-8");
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "spec-routing-split-"));
  const specs = join(root, "specs");

  spec(specs, "PLAIN-ONE.md", "governs: the first plain spec, one file one row\ntestable: true");
  spec(specs, "PLAIN-TWO.md", "governs: the second plain spec, one file one row\ntestable: true");

  const split = join(specs, "split-parent");
  spec(split, "INDEX.md", "governs: the split parent's own description, read from its index\ntestable: true");
  spec(split, "member-alpha.md", "governs: alpha member of the split parent\ntestable: true");
  spec(split, "member-beta.md", "governs: beta member of the split parent\ntestable: true");
  spec(split, "member-gamma.md", "governs: gamma member of the split parent\ntestable: true");

  const other = join(specs, "other-parent");
  spec(other, "INDEX.md", "governs: the other parent's own description, read from its index\ntestable: true");
  spec(other, "other-one.md", "governs: first member of the other parent\ntestable: true");
  spec(other, "other-two.md", "governs: second member of the other parent\ntestable: true");
});

afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
});

function routingTable(): string {
  generateAgentsMdContent(root, "code", []);
  const path = join(root, ".claude", "rules", "specs-routing.md");
  if (!existsSync(path)) throw new Error(`the scaffold wrote no ${path}`);
  return readFileSync(path, "utf-8");
}

/** The spec rows only: `| <file> | <governs> | <testable> |`, header and divider dropped. */
function rows(md: string): string[] {
  return md
    .split("\n")
    .filter(l => l.startsWith("| ") && !l.startsWith("| Spec ") && !l.startsWith("|--"));
}

describe("SC-280: split files sharing a common parent group under one routing entry", () => {
  test("control: each plain spec keeps a row of its own", () => {
    const table = rows(routingTable());
    expect(table.filter(r => r.startsWith("| PLAIN-ONE.md "))).toHaveLength(1);
    expect(table.filter(r => r.startsWith("| PLAIN-TWO.md "))).toHaveLength(1);
  });

  test("SC-280: a split parent is exactly one row, with its INDEX.md governs, and no row names a member or the INDEX", () => {
    const md = routingTable();
    const table = rows(md);
    const parentRows = table.filter(r => r.includes("split-parent"));
    expect(parentRows).toHaveLength(1);
    expect(parentRows[0]).toStartWith("| split-parent/ (3 specs) ");
    expect(parentRows[0]).toContain("the split parent's own description, read from its index");
    for (const member of ["member-alpha", "member-beta", "member-gamma", "INDEX"]) {
      expect(table.join("\n"), `a routing row names ${member}`).not.toContain(member);
    }
  });

  test("two parents are two rows, each counting only its own members", () => {
    const table = rows(routingTable());
    const split = table.filter(r => r.startsWith("| split-parent/ "));
    const other = table.filter(r => r.startsWith("| other-parent/ "));
    expect(split).toHaveLength(1);
    expect(other).toHaveLength(1);
    expect(split[0]).toStartWith("| split-parent/ (3 specs) ");
    expect(other[0]).toStartWith("| other-parent/ (2 specs) ");
    expect(other[0]).toContain("the other parent's own description, read from its index");
  });

  test("this repository: every folder under specs/ is exactly one scanSpecs entry counting its members, and no member is an entry", () => {
    const repo = resolve(import.meta.dir, "..");
    const specsDir = join(repo, "specs");
    const folders = readdirSync(specsDir).filter(n => statSync(join(specsDir, n)).isDirectory());
    // Not vacuous: this repository's split spec is a folder.
    expect(folders).toContain("bootstrap-data-flow");

    const entries = scanSpecs(repo).map(e => e.file);
    for (const folder of folders) {
      const members = readdirSync(join(specsDir, folder)).filter(f => f.endsWith(".md") && f !== "INDEX.md");
      const mine = entries.filter(e => e.startsWith(`${folder}/`));
      if (members.length === 0) {
        expect(mine, `${folder}/ holds no member, so it has no entry`).toHaveLength(0);
        continue;
      }
      expect(mine).toEqual([`${folder}/ (${members.length} specs)`]);
      for (const m of members) {
        expect(entries, `${m} became an entry of its own`).not.toContain(m);
        expect(entries.some(e => e.includes(m))).toBe(false);
      }
    }
    expect(entries.some(e => e.includes("INDEX.md"))).toBe(false);
  });
});
