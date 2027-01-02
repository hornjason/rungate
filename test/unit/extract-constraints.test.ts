import { test, expect, describe, afterEach } from "bun:test";
import { mkdirSync, writeFileSync, rmSync, existsSync, readFileSync } from "fs";
import { join } from "path";
import {
  extractConstraints,
  contentHash,
  loadExistingConstraints,
  unreadConstraintSection,
  hardConstraintsSection,
} from "../../scripts/extract-constraints";

function createTempDir(): string {
  const dir = join("/tmp", `ec-test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

describe("extract-constraints: signal phrase extraction", () => {
  let tmpDir: string;

  afterEach(() => {
    if (tmpDir && existsSync(tmpDir)) rmSync(tmpDir, { recursive: true });
  });

  test("finds 'do not remove' pattern", async () => {
    tmpDir = createTempDir();
    mkdirSync(join(tmpDir, "docs"), { recursive: true });
    writeFileSync(
      join(tmpDir, "docs", "RULES.md"),
      "# Rules\n\nThis is a guard. Do not remove the safety check or tests will break.\n\nMore text here.\n"
    );
    const result = await extractConstraints(tmpDir);
    const found = result.candidates.some((c) => /do not remove/i.test(c.rule));
    expect(found).toBe(true);
  });

  test("finds 'intentional' pattern", async () => {
    tmpDir = createTempDir();
    mkdirSync(join(tmpDir, "specs"), { recursive: true });
    writeFileSync(
      join(tmpDir, "specs", "DESIGN.md"),
      "---\ntestable: true\ndoc-type: spec\n---\n# Design\n\nThe duplication here is intentional because each consumer has different lifetimes.\n"
    );
    const result = await extractConstraints(tmpDir);
    const found = result.candidates.some((c) => /intentional/i.test(c.rule));
    expect(found).toBe(true);
  });
});

describe("extract-constraints: a doc rule is cited at the line it starts on (#5497)", () => {
  let tmpDir: string;

  afterEach(() => {
    if (tmpDir && existsSync(tmpDir)) rmSync(tmpDir, { recursive: true });
  });

  async function mine(rel: string, body: string) {
    tmpDir = createTempDir();
    mkdirSync(join(tmpDir, "docs"), { recursive: true });
    writeFileSync(join(tmpDir, rel), body);
    return (await extractConstraints(tmpDir)).candidates;
  }

  test("a rule opening a paragraph after a blank line is cited at its own line", async () => {
    const all = await mine(
      "CONTRIBUTING.md",
      "# Contributing\n\nOpen a pull request against `main`. Every change needs a test.\n\nNever commit generated files under `dist/`.\n",
    );
    const rule = "Never commit generated files under `dist/`";
    const hits = all.filter((c) => c.rule.startsWith("Never commit generated files"));
    expect(hits).toHaveLength(1);
    expect(hits[0].rule).toBe(rule);
    expect(hits[0].hash).toBe(contentHash(rule));
    expect(hits[0].source).toBe("CONTRIBUTING.md:5");
    expect(hits[0].context).toContain("Never commit generated files");
  });

  test("a rule on the line right after a full stop is cited at its own line", async () => {
    const all = await mine(
      "docs/deploy.md",
      "# Deploy\n\nDeploys run from the release job.\nNever deploy from a laptop.\n",
    );
    const hits = all.filter((c) => c.rule.startsWith("Never deploy from a laptop"));
    expect(hits).toHaveLength(1);
    expect(hits[0].hash).toBe(contentHash(hits[0].rule));
    expect(hits[0].source).toBe("docs/deploy.md:4");
    expect(hits[0].context).toContain("Never deploy from a laptop");
  });

  test("a rule after a semicolon on the same line keeps its line", async () => {
    const all = await mine(
      "docs/deploy.md",
      "# Deploy\n\nDeploys run from the release job.\nNever deploy from a laptop.\n\nRoutes are static; always register them at startup.\n",
    );
    const hits = all.filter((c) => /always register them at startup/.test(c.rule));
    expect(hits).toHaveLength(1);
    expect(hits[0].source).toBe("docs/deploy.md:6");
  });

  test("a bullet rule keeps its line, and the candidate count is what the patterns mine", async () => {
    const all = await mine(
      "docs/deploy.md",
      "# Deploy\n\nDeploys run from the release job.\n- Never deploy from a laptop.\n\nNever skip the smoke test.\n",
    );
    const bullet = all.filter((c) => /deploy from a laptop/.test(c.rule));
    expect(bullet).toHaveLength(1);
    expect(bullet[0].source).toBe("docs/deploy.md:4");
    expect(all.filter((c) => c.source.startsWith("docs/deploy.md"))).toHaveLength(2);
  });
});

describe("extract-constraints: deduplication", () => {
  let tmpDir: string;

  afterEach(() => {
    if (tmpDir && existsSync(tmpDir)) rmSync(tmpDir, { recursive: true });
  });

  test("removes candidates matching existing Hard Constraints", async () => {
    tmpDir = createTempDir();
    mkdirSync(join(tmpDir, "docs"), { recursive: true });
    writeFileSync(
      join(tmpDir, "AGENTS.md"),
      "## Hard Constraints (non-inferrable)\n\n- **Safety check** — never remove the safety check from the pipeline\n"
    );
    writeFileSync(
      join(tmpDir, "docs", "RULES.md"),
      "# Rules\n\n- Agents must never remove the safety check from the pipeline.\n"
    );
    const result = await extractConstraints(tmpDir);
    expect(result.deduped.existingConstraints).toBeGreaterThanOrEqual(1);
    const found = result.candidates.some((c) => /never remove the safety check/i.test(c.rule));
    expect(found).toBe(false);
  });

  test("content hash dedup works for rejected-constraints.md", async () => {
    tmpDir = createTempDir();
    mkdirSync(join(tmpDir, "docs"), { recursive: true });
    mkdirSync(join(tmpDir, "reference"), { recursive: true });

    const rule = "Do not remove the legacy adapter until migration completes";
    const hash = contentHash(rule.replace(/^[-*] /, "").trim().replace(/[.;]$/, ""));

    writeFileSync(
      join(tmpDir, "reference", "rejected-constraints.md"),
      `# Rejected Constraints\n\n| Hash | Rule | Source | Rejected |\n|------|------|--------|----------|\n| ${hash} | Do not remove the legacy... | RULES.md:5 | 2026-09-18 |\n`
    );
    writeFileSync(
      join(tmpDir, "docs", "RULES.md"),
      `# Rules\n\n${rule}.\n`
    );

    const result = await extractConstraints(tmpDir);
    expect(result.deduped.rejectedPrior).toBeGreaterThanOrEqual(1);
  });
});

describe("extract-constraints: output structure", () => {
  let tmpDir: string;

  afterEach(() => {
    if (tmpDir && existsSync(tmpDir)) rmSync(tmpDir, { recursive: true });
  });

  test("output JSON has correct structure", async () => {
    tmpDir = createTempDir();
    mkdirSync(join(tmpDir, "docs"), { recursive: true });
    writeFileSync(
      join(tmpDir, "docs", "GUIDE.md"),
      "# Guide\n\nThis flag is permanently disabled for compliance reasons.\n"
    );
    const result = await extractConstraints(tmpDir);

    expect(result).toHaveProperty("candidates");
    expect(result).toHaveProperty("deduped");
    expect(result).toHaveProperty("staleness");
    expect(result.deduped).toHaveProperty("existingConstraints");
    expect(result.deduped).toHaveProperty("rejectedPrior");
    expect(result.deduped).toHaveProperty("candidatesRemoved");
    expect(Array.isArray(result.candidates)).toBe(true);
    expect(Array.isArray(result.staleness)).toBe(true);

    if (result.candidates.length > 0) {
      const c = result.candidates[0];
      expect(c).toHaveProperty("rule");
      expect(c).toHaveProperty("source");
      expect(c).toHaveProperty("context");
      expect(c).toHaveProperty("hash");
    }
  });
});

describe("extract-constraints: root-level scanning", () => {
  let tmpDir: string;

  afterEach(() => {
    if (tmpDir && existsSync(tmpDir)) rmSync(tmpDir, { recursive: true });
  });

  test("scans arbitrary root-level .md files beyond hardcoded list", async () => {
    tmpDir = createTempDir();
    // Create a root .md file that is NOT in the hardcoded list
    writeFileSync(
      join(tmpDir, "POV-SPEC.md"),
      "# POV Spec\n\nThis behavior is intentional and by design for the POV pipeline.\n"
    );
    writeFileSync(
      join(tmpDir, "CUSTOM-RULES.md"),
      "# Custom Rules\n\nDo not remove the validation gate under any circumstances.\n"
    );
    const result = await extractConstraints(tmpDir);
    // Should find candidates from root .md files not in the hardcoded list
    const povFound = result.candidates.some((c) => c.source.includes("POV-SPEC.md"));
    const customFound = result.candidates.some((c) => c.source.includes("CUSTOM-RULES.md"));
    expect(povFound).toBe(true);
    expect(customFound).toBe(true);
  });
});

describe("extract-constraints: numbered bold rule extraction", () => {
  let tmpDir: string;

  afterEach(() => {
    if (tmpDir && existsSync(tmpDir)) rmSync(tmpDir, { recursive: true });
  });

  test("recognizes numbered bold rules as constraint candidates", async () => {
    tmpDir = createTempDir();
    mkdirSync(join(tmpDir, "docs"), { recursive: true });
    writeFileSync(
      join(tmpDir, "docs", "PRINCIPLES.md"),
      "# Principles\n\n1. **Never commit secrets to the repository**\n2. **Always run tests before merging**\n3. **Verify before asserting any claim**\n"
    );
    const result = await extractConstraints(tmpDir);
    const found = result.candidates.some((c) => /never commit secrets/i.test(c.rule));
    expect(found).toBe(true);
    // Should find at least one numbered bold rule candidate
    expect(result.candidates.length).toBeGreaterThanOrEqual(1);
  });
});

describe("extract-constraints: ADR staleness exemption", () => {
  let tmpDir: string;

  afterEach(() => {
    if (tmpDir && existsSync(tmpDir)) rmSync(tmpDir, { recursive: true });
  });

  test("ADR files are included in scan but exempt from staleness", async () => {
    tmpDir = createTempDir();
    mkdirSync(join(tmpDir, "docs", "adr"), { recursive: true });
    writeFileSync(
      join(tmpDir, "docs", "adr", "ADR-001.md"),
      "# ADR-001\n\nThis decision is intentional and by design — we chose X over Y.\n"
    );
    const result = await extractConstraints(tmpDir);
    const adrCandidate = result.candidates.some((c) => c.source.includes("ADR-001"));
    expect(adrCandidate).toBe(true);
    const adrStale = result.staleness.some((s) => s.file.includes("ADR-001"));
    expect(adrStale).toBe(false);
  });
});

describe("#1644: Hard Constraints is read as a list, in both markdown forms", () => {
  // The seven rules in this repository's own AGENTS.md are a NUMBERED list,
  // and the loader matched only `- `. The section matched, 31 lines were
  // read, and the filter kept 0 — so every rule was invisible to the dedup
  // and nothing said so. Raised by the required reviewer on #1644.
  let tmpDir: string;

  afterEach(() => {
    if (tmpDir && existsSync(tmpDir)) rmSync(tmpDir, { recursive: true });
  });

  const plant = (section: string): string => {
    const dir = createTempDir();
    writeFileSync(join(dir, "AGENTS.md"), `# p\n\n## Hard Constraints\n\n${section}\n\n## Other\n\nx\n`);
    return dir;
  };

  test("a numbered rule is read, and so is a dashed one", () => {
    tmpDir = plant("1. **Proof.** The proof is a test, not a tick.");
    expect(loadExistingConstraints(tmpDir)).toEqual(["the proof is a test, not a tick."]);
    rmSync(tmpDir, { recursive: true });

    // The control for the fix: the form that ALREADY worked must still work,
    // or widening the matcher would have traded one blind spot for another.
    tmpDir = plant("- **Proof.** The proof is a test, not a tick.");
    expect(loadExistingConstraints(tmpDir)).toEqual(["the proof is a test, not a tick."]);
  });

  test("a wrapped item is one constraint, not its first line", () => {
    // Without the join this yields the fragment `specs still`, and dedup is
    // substring containment both ways — a short fragment silently swallows
    // candidates that merely contain it.
    tmpDir = plant("1. **A spec says what must be true.** Specs still\n   carry checkboxes. Work comes off the tracker.");
    const got = loadExistingConstraints(tmpDir);
    expect(got).toHaveLength(1);
    expect(got[0]).toBe("specs still carry checkboxes. work comes off the tracker.");
  });

  test("a trailing note after the last item is not glued onto it", () => {
    // Three terminators, not one. The first version stopped a continuation
    // only at the next list marker, so ordinary trailing prose lengthened
    // the last constraint silently — and dedup is substring containment,
    // so a constraint carrying a paragraph it does not own changes what it
    // swallows. Raised by the required reviewer on #1644.
    tmpDir = plant("1. **Proof.** The proof is a test, not a tick.\n\nThese rules were agreed in October and are reviewed quarterly.");
    expect(loadExistingConstraints(tmpDir)).toEqual(["the proof is a test, not a tick."]);
    rmSync(tmpDir, { recursive: true });

    // ...but an unindented line with NO blank line before it is a
    // CommonMark *lazy continuation* and belongs to the item. The first
    // terminator fix dropped it, which is the same defect pointing the
    // other way — half a sentence missing instead of a paragraph gained.
    // Raised by the required reviewer one round after the one above.
    tmpDir = plant("1. **Proof.** The proof is a test,\nnot a tick.");
    expect(loadExistingConstraints(tmpDir)).toEqual(["the proof is a test, not a tick."]);
    rmSync(tmpDir, { recursive: true });

    // An INDENTED line after a blank line is a second paragraph of the
    // same item, and still belongs to it.
    tmpDir = plant("1. **Proof.** The proof is a test.\n\n   And it must fail.");
    expect(loadExistingConstraints(tmpDir)).toEqual(["the proof is a test. and it must fail."]);
    rmSync(tmpDir, { recursive: true });

    // The control: a genuinely INDENTED continuation must still be joined,
    // or the terminator would have broken the wrap fix it sits beside.
    tmpDir = plant("1. **Proof.** The proof is a test,\n   not a tick.");
    expect(loadExistingConstraints(tmpDir)).toEqual(["the proof is a test, not a tick."]);
  });

  test("the reporter and the parser read the same section", () => {
    // Both held a byte-identical copy of the section regex and nothing tied
    // them together. A checker that can disagree with the thing it checks
    // reports on a section that was never parsed.
    tmpDir = plant("1. **Proof.** The proof is a test, not a tick.");
    expect(hardConstraintsSection(tmpDir)).toContain("The proof is a test");
    expect(hardConstraintsSection(createTempDir())).toBeNull();
  });

  test("the real AGENTS.md parses to every rule in it", () => {
    // The input the finding was actually about. A fixture can agree with a
    // fixture; this is the file that went unread.
    //
    // Counted from the file rather than written as a literal. The literal
    // was `7`, and adding rule 8 turned this red in CI having said nothing
    // about the parser — the number is a census of a document that grows,
    // so hardcoding it makes every new rule look like a parser regression.
    // The parser is still what is under test: it must find ALL of them, and
    // the `proved-by:` assertion below pins that it is reading content and
    // not merely counting list markers.
    const root = join(import.meta.dir, "..", "..");
    const section = hardConstraintsSection(root)!;
    const numbered = section.split("\n").filter((l) => /^\d+\. \*\*/.test(l)).length;
    expect(numbered, "no numbered rules were found, so the count is vacuous").toBeGreaterThan(0);
    const got = loadExistingConstraints(root);
    expect(got).toHaveLength(numbered);
    expect(got.some((c) => c.includes("proved-by:"))).toBe(true);
  });

  test("an unreadable section is reported, and an absent one is not", async () => {
    // The half that makes zero mean something. A section holding prose
    // parses to no constraints and used to be indistinguishable from a
    // project that has none.
    tmpDir = plant("These are our rules and we take them seriously.");
    expect(loadExistingConstraints(tmpDir)).toEqual([]);
    expect(unreadConstraintSection(tmpDir)).toContain("parsed to 0 constraints");
    expect((await extractConstraints(tmpDir, { apply: false })).unreadConstraints).toContain("parsed to 0");
    rmSync(tmpDir, { recursive: true });

    // The control. A readable section is silent — otherwise the signal
    // fires on every project and nobody reads it.
    tmpDir = plant("1. **Proof.** The proof is a test, not a tick.");
    expect(unreadConstraintSection(tmpDir)).toBeNull();
    expect((await extractConstraints(tmpDir, { apply: false })).unreadConstraints).toBeNull();
  });
});
