/**
 * Covers CRC-A3 (CODE-REVIEW-CONVERGENCE-SPEC.md).
 *
 * `lib/claude-md-contract.ts` reads `CLAUDE.md` the way Claude Code loads it,
 * following each `@path` import, and names which of the four parts CRC-A3
 * asks for (stack, conventions, goals, non-goals) nothing it read states.
 * "Short" is the byte budget `scripts/check-instruction-surface.ts` already
 * enforces, and "points elsewhere for detail" is the `@AGENTS.md` import and
 * the routing rules it reaches. This file is the check the spec's open-items
 * note said was missing: one planted fixture per missing part, the consumer
 * bridge exactly as the scaffold writes it, and a run over this repository's
 * own files.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
import {
  CONTRACT_PARTS,
  MAX_IMPORT_HOPS,
  type ContractPart,
  importPaths,
  readClaudeMdContract,
  visibleText,
} from "../lib/claude-md-contract";
import { generateAgentsMd } from "../lib/generators/agents-md";
import { mockProjectScan } from "../lib/generators/types";
import { createClaudeMdBridge } from "../lib/scaffold/steps";

const REPO_ROOT = join(import.meta.dir, "..");

const scratch: string[] = [];
afterAll(() => {
  for (const d of scratch.splice(0)) rmSync(d, { recursive: true, force: true });
});

function plant(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "claude-md-contract-"));
  scratch.push(root);
  for (const [name, body] of Object.entries(files)) {
    const p = join(root, name);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, body);
  }
  return root;
}

/** One block per part, so a fixture can leave exactly one out. */
const PART_TEXT: Record<ContractPart, string> = {
  stack: "**Tech:** Bun, TypeScript\n",
  conventions: "## Rules\n\n- Run the tests before you commit.\n",
  goals: "## Project Identity\n\nA harness that ships an issue to a merged PR.\n",
  "non-goals": "## Non-goals\n\n- Shipping fast for its own sake.\n",
};

function claudeMdWithout(missing: ContractPart | null): string {
  return ["# Project Rules\n", ...CONTRACT_PARTS.filter(p => p !== missing).map(p => PART_TEXT[p])].join("\n");
}

function missingIn(root: string): ContractPart[] {
  const reading = readClaudeMdContract(root);
  if (reading.status !== "measured") throw new Error(`expected a reading, got UNMEASURED: ${reading.reason}`);
  return reading.missing;
}

describe("CRC-A3: each part is required on its own", () => {
  test("CMC-1: a CLAUDE.md stating all four parts is missing none", () => {
    expect(missingIn(plant({ "CLAUDE.md": claudeMdWithout(null) }))).toEqual([]);
  });

  for (const part of CONTRACT_PARTS) {
    test(`CMC-2 (${part}): a CLAUDE.md missing only ${part} is missing exactly that`, () => {
      expect(missingIn(plant({ "CLAUDE.md": claudeMdWithout(part) }))).toEqual([part]);
    });
  }

  test("CMC-3: a heading with nothing under it states nothing", () => {
    const body = claudeMdWithout("non-goals") + "\n## Non-goals\n\n## Commands\n\n| a | b |\n";
    expect(missingIn(plant({ "CLAUDE.md": body }))).toEqual(["non-goals"]);
  });

  test("CMC-4: a section whose only content is an HTML comment states nothing, because Claude Code strips it", () => {
    const body = claudeMdWithout("non-goals") + "\n## Non-goals\n\n<!-- TODO: say what this is not -->\n";
    expect(missingIn(plant({ "CLAUDE.md": body }))).toEqual(["non-goals"]);
  });

  test("CMC-5: a part shown inside a fenced code block is not stated", () => {
    const body = claudeMdWithout("stack") + "\n```md\n**Tech:** Bun\n```\n";
    expect(missingIn(plant({ "CLAUDE.md": body }))).toEqual(["stack"]);
  });

  test("CMC-6: a subheading belongs to its section, so `## Hard Constraints` then `### …` then text states conventions", () => {
    const body = claudeMdWithout("conventions") + "\n## Hard Constraints\n\n### How we work\n\n1. One issue, one PR.\n";
    expect(missingIn(plant({ "CLAUDE.md": body }))).toEqual([]);
  });
});

describe("CRC-A3: the file is CLAUDE.md plus what it imports", () => {
  test("CMC-7: the consumer bridge exactly as the scaffold writes it reads through to AGENTS.md", () => {
    const root = plant({});
    createClaudeMdBridge(root, []);
    writeFileSync(join(root, "AGENTS.md"), claudeMdWithout(null));
    const reading = readClaudeMdContract(root);
    expect(reading).toEqual({ status: "measured", read: ["CLAUDE.md", "AGENTS.md"], missing: [] });
  });

  test("CMC-8: the same bridge over a generated AGENTS.md with no non-goals names exactly that gap", () => {
    const root = plant({});
    createClaudeMdBridge(root, []);
    const scan = mockProjectScan({ root, techStack: ["Bun"], identity: "A consumer app." });
    writeFileSync(join(root, "AGENTS.md"), generateAgentsMd(scan, "2026-11-30"));
    expect(missingIn(root)).toEqual(["non-goals"]);
  });

  test("CMC-9: a generated AGENTS.md carrying a Non-goals section meets the contract through the bridge", () => {
    const root = plant({ "AGENTS.md": "---\nowner: x\n---\n\n# p\n\n## Non-goals\n\n- Being a deploy tool.\n" });
    createClaudeMdBridge(root, []);
    const scan = mockProjectScan({ root, techStack: ["Bun"], identity: "A consumer app." });
    writeFileSync(join(root, "AGENTS.md"), generateAgentsMd(scan, "2026-11-30"));
    expect(missingIn(root)).toEqual([]);
  });

  test("CMC-10: an `@path` inside a code span is a mention, not an import, wherever the @ sits in the span", () => {
    for (const mention of ["See `@NONGOALS.md` for what this is not.", "Run `cat @NONGOALS.md | less` to see it."]) {
      const root = plant({
        "CLAUDE.md": claudeMdWithout("non-goals") + `\n${mention}\n`,
        "NONGOALS.md": PART_TEXT["non-goals"],
      });
      expect(missingIn(root), mention).toEqual(["non-goals"]);
    }
  });

  test("CMC-11: a relative import resolves against the file that holds it", () => {
    const root = plant({
      "CLAUDE.md": claudeMdWithout("non-goals") + "\n@docs/rules.md\n",
      "docs/rules.md": "@nongoals.md\n",
      "docs/nongoals.md": PART_TEXT["non-goals"],
      "nongoals.md": "nothing here\n",
    });
    expect(missingIn(root)).toEqual([]);
  });

  test(`CMC-12: imports nest to ${MAX_IMPORT_HOPS} hops and no further`, () => {
    const chain = (hops: number) => {
      const files: Record<string, string> = { "CLAUDE.md": claudeMdWithout("non-goals") + "\n@h1.md\n" };
      for (let i = 1; i < hops; i++) files[`h${i}.md`] = `@h${i + 1}.md\n`;
      files[`h${hops}.md`] = PART_TEXT["non-goals"];
      return plant(files);
    };
    expect(missingIn(chain(MAX_IMPORT_HOPS))).toEqual([]);
    expect(missingIn(chain(MAX_IMPORT_HOPS + 1))).toEqual(["non-goals"]);
  });

  test("CMC-13: an import cycle ends, and each file is read once", () => {
    const root = plant({ "CLAUDE.md": claudeMdWithout(null) + "\n@a.md\n", "a.md": "@b.md\n", "b.md": "@a.md\n@CLAUDE.md\n" });
    const reading = readClaudeMdContract(root);
    expect(reading).toEqual({ status: "measured", read: ["CLAUDE.md", "a.md", "b.md"], missing: [] });
  });

  test("CMC-14: an import that leaves the repository is not read", () => {
    const outside = plant({ "nongoals.md": PART_TEXT["non-goals"] });
    const root = plant({ "CLAUDE.md": claudeMdWithout("non-goals") + `\n@${join(outside, "nongoals.md")}\n` });
    expect(missingIn(root)).toEqual(["non-goals"]);
  });

  test("CMC-15: a quoted path is not imported, and an escaped space is part of the path", () => {
    expect(importPaths(visibleText('@"x.md" and @Design\\ Docs/a.md and a@b.com'))).toEqual(["Design Docs/a.md"]);
  });

  // Review of #3141, round 1: an import line is a directive, not text, so it
  // cannot fill the heading it sits under.
  test("CMC-18: the bridge appended under a bare heading does not state that part", () => {
    const root = plant({ "CLAUDE.md": claudeMdWithout("non-goals") + "\n## Non-goals\n" });
    createClaudeMdBridge(root, []);
    writeFileSync(join(root, "AGENTS.md"), "# app\n\nNothing about non-goals here.\n");
    expect(missingIn(root)).toEqual(["non-goals"]);
  });

  test("CMC-19: an import under a heading that loads nothing does not state that part", () => {
    for (const target of ["MISSING.md", "~/notes.md"]) {
      const root = plant({ "CLAUDE.md": claudeMdWithout("non-goals") + `\n## Non-goals\n\n@${target}\n` });
      expect(missingIn(root), target).toEqual(["non-goals"]);
    }
  });

  test("CMC-20: a heading at the end of one file is not filled by the next file's opening text", () => {
    const root = plant({
      "CLAUDE.md": claudeMdWithout("non-goals") + "\n@NEXT.md\n\n## Non-goals\n",
      "NEXT.md": "---\nowner: x\n---\n\nPlain text before any heading.\n",
    });
    expect(missingIn(root)).toEqual(["non-goals"]);
  });
});

// Review of #3141, round 4: the generator carries `## Non-goals` and no other
// level, so the contract counts that level only; a part it passes survives a
// re-scaffold.
describe("CRC-A3: non-goals count at the level the generator carries", () => {
  test("CMC-21: a `### Non-goals` or `# Non-goals` section does not state non-goals; `## Non-goals` does", () => {
    for (const heading of ["### Non-goals", "# Non-goals", "#### Non goals"]) {
      const root = plant({ "CLAUDE.md": claudeMdWithout("non-goals") + `\n${heading}\n\n- Being a deploy tool.\n` });
      expect(missingIn(root), heading).toEqual(["non-goals"]);
    }
    const root = plant({ "CLAUDE.md": claudeMdWithout("non-goals") + "\n## Non-Goals\n\n- Being a deploy tool.\n" });
    expect(missingIn(root)).toEqual([]);
  });
});

describe("CRC-A3: a file nobody could read is UNMEASURED", () => {
  test("CMC-16: no CLAUDE.md reads UNMEASURED, never as all four missing", () => {
    const reading = readClaudeMdContract(plant({ "AGENTS.md": claudeMdWithout(null) }));
    expect(reading.status).toBe("unmeasured");
  });
});

describe("CRC-A3: this repository's CLAUDE.md", () => {
  test("CMC-17: states stack, conventions, goals and non-goals, read through its imports", () => {
    const reading = readClaudeMdContract(REPO_ROOT);
    expect(reading.status).toBe("measured");
    if (reading.status !== "measured") return;
    expect(reading.read.slice(0, 2)).toEqual(["CLAUDE.md", "AGENTS.md"]);
    expect(
      reading.missing,
      `CLAUDE.md and what it imports do not state: ${reading.missing.join(", ")}. ` +
        "Add the missing part under its heading in CLAUDE.md, or in AGENTS.md, where a re-scaffold carries `## Non-goals` forward.",
    ).toEqual([]);
  });
});
