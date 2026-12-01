/**
 * Covers SC-2814 (SCAFFOLD-DECOMPOSITION-SPEC.md): rungate derives each
 * feature's proof chain (claims, criteria, tests, mutation records) and its
 * ADRs from ADR criteria tables, keeping the source row and the provenance
 * class of every link (ADR-028, #2890).
 *
 * One planted repository, read by the real `featureProof`. Each file in it is
 * there to make one rule observable, and every assertion names the row the
 * rule is about, so a rule that drifts names what it broke. The criterion ids
 * are fixture ids (9000 and up), so they tick nothing.
 */
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";

import { featureProof, type FeatureProofReading } from "../lib/feature-proof";
import { scScanTestTimeout } from "./helpers/sc-scan-budget";

setDefaultTimeout(scScanTestTimeout());

const scratch = mkdtempSync(join(tmpdir(), "rungate-2890-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function plant(files: Record<string, string>): string {
  const root = mkdtempSync(join(scratch, "repo-"));
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  return root;
}

const HEADER = "| Criterion | Outcome | Files | Milestone | Blocked by |\n|---|---|---|---|---|";

const FILES: Record<string, string> = {
  "lib/alpha.ts": 'import { helper } from "./helper";\nexport const alpha = helper();\n',
  "lib/helper.ts": "export const helper = () => 1;\n",
  "lib/beta.ts": "export const beta = 2;\n",
  "lib/quiet.ts": "export const quiet = 3;\n",
  "lib/orphan.ts": "export const orphan = 4;\n",
  "test/lonely.test.ts": "export const lonely = 5;\n",
  // Alpha's ADR rows: 9001 is tested, 9002 has a row and no test, 9004 is in a table that has a generator marker and a test checking it.
  "docs/adr/ADR-900-alpha.md": `# ADR-900\n\n${HEADER}\n| SC-9001 | alpha has a proof chain | lib/alpha.ts | — | — |\n| SC-9002 | alpha is never tested by anyone | lib/helper.ts, lib/quiet.ts | — | — |\n| SC-9003 | beta has a proof chain too | lib/beta.ts | — | — |\n`,
  // A generated ADR with a test that names it and its generator: its rows are checked.
  "docs/adr/ADR-901-generated.md": `---\ngenerated-by: scripts/gen-adr.ts\n---\n# ADR-901\n\n${HEADER}\n| SC-9005 | a checked row about alpha | lib/alpha.ts | — | — |\n`,
  // An ADR with no table links nothing.
  // A second table in one ADR is not read by the parser, and that is said.
  "docs/adr/ADR-903-two-tables.md": `# ADR-903\n\n${HEADER}\n| SC-9007 | the first table is read | lib/beta.ts | — | — |\n\nLater:\n\n${HEADER}\n| SC-9008 | the second table is not read | lib/beta.ts | — | — |\n`,
  "docs/adr/ADR-902-prose.md": "# ADR-902\n\nAlpha is mentioned here in prose: lib/alpha.ts.\n",
  "specs/X-SPEC.md": "---\nserves: 1, 99\n---\n# X\n\n- [ ] SC-9001: alpha has a chain\n- [ ] SC-9002: alpha is tested\n- [ ] SC-9003: beta has a chain\n",
  "specs/Y-SPEC.md": "---\ncriteria: none\ncriteria-reason: a stub\n---\n# Y\n",
  "SUCCESS.md": "# Success\n\n### Claim 1 — the first claim is true\n\n**How it fails:** it does not.\n",
  // Loads alpha directly and declares 9001 as a label.
  "test/alpha.test.ts": 'import { alpha } from "../lib/alpha";\n\n// SC-9001: alpha has a chain\nexport const x = alpha;\n',
  // Loads alpha only through helper, and mentions 9002 in the middle of a sentence: a citation, not a claim.
  "test/helper.test.ts": 'import { helper } from "../lib/helper";\n\n// The quiet row, SC-9002, is a criterion this file talks about.\nexport const x = helper;\n',
  // Loads beta, and claims 9003 through a test title.
  "test/beta.test.ts": 'import { beta } from "../lib/beta";\nimport { test } from "bun:test";\n\ntest("SC-9003: beta works", () => beta);\n',
  // Loads a feature file with a type-only import: not loaded at run time.
  "test/types.test.ts": 'import type { alpha } from "../lib/alpha";\n\n// covers SC-9006\nexport type X = typeof alpha;\n',
  // Names the generated ADR and its generator, so that ADR is checked.
  "test/adr-fresh.test.ts": '// scripts/gen-adr.ts writes docs/adr/ADR-901-generated.md\nexport const x = "docs/adr/ADR-901-generated.md scripts/gen-adr.ts";\n',
  "reference/mutations/m1.md": "# m1\n\n**Guard:** `test/alpha.test.ts`\n",
  "reference/mutations/m2.md": "# m2\n\n**Guard:** test/beta.test.ts:12 and test/helper.test.ts\n",
  "reference/mutations/m3.md": "# m3\n\nno guard line at all\n",
  "reference/mutations/m4.md": "# m4\n\n**Guard:** the alpha suite\n",
  "reference/mutations/m5.md": "# m5\n\n**Guard:** test/gone.test.ts\n",
};

const FEATURES = [
  { name: "alpha", entryFiles: ["lib/alpha.ts"] },
  { name: "beta", entryFiles: ["lib/beta.ts"] },
  { name: "unattached", entryFiles: ["lib/quiet.ts"] },
  { name: "orphan", entryFiles: ["lib/orphan.ts"] },
  // A feature whose own entry is a test file: a test is not evidence for itself.
  { name: "self", entryFiles: ["test/lonely.test.ts"] },
];

function measured(root: string, opts = {}): FeatureProofReading {
  return featureProof(root, FEATURES, opts);
}
const feature = (r: FeatureProofReading, name: string) => r.features.find(f => f.feature === name)!;

describe("SC-2814: each feature's proof chain and ADR links are derived", () => {
  const root = plant(FILES);
  const all = measured(root);
  const alpha = feature(all, "alpha");

  test("every source was read", () => {
    expect(all.readings).toEqual({
      adrs: { measured: true },
      specs: { measured: true },
      tests: { measured: true },
      claims: { measured: true },
      mutations: { measured: true },
    });
  });

  describe("a criterion belongs to a feature two ways, each with its own row", () => {
    test("an ADR row listing a feature file is an adr-row link, with the row as written", () => {
      const c = alpha.criteria.find(x => x.id === "SC-9001")!;
      expect(c.adrRows.map(r => r.source)).toEqual([
        { path: "docs/adr/ADR-900-alpha.md", line: 5, text: "| SC-9001 | alpha has a proof chain | lib/alpha.ts | — | — |" },
      ]);
    });

    test("a declaring-position claim in a test that loads the feature is a test-claim link, with its line", () => {
      const c = alpha.criteria.find(x => x.id === "SC-9001")!;
      expect(c.testClaims).toEqual([
        { test: "test/alpha.test.ts", source: { path: "test/alpha.test.ts", line: 3, text: "// SC-9001: alpha has a chain" }, class: "declared-in-code" },
      ]);
    });

    test("a criterion with a row and no claim shows the gap: adr-row kept, no test-claim", () => {
      const c = alpha.criteria.find(x => x.id === "SC-9002")!;
      expect(c.adrRows.length).toBe(1);
      expect(c.testClaims).toEqual([]);
    });

    test("a row naming only another feature's file does not link here", () => {
      expect(alpha.criteria.map(c => c.id)).not.toContain("SC-9003");
      expect(feature(all, "beta").criteria.map(c => c.id)).toEqual(["SC-9003", "SC-9007"]);
    });

    test("a mention in the middle of a sentence is a citation, not a claim", () => {
      expect(alpha.criteria.find(x => x.id === "SC-9002")!.testClaims).toEqual([]);
    });

    test("a test title is a claim", () => {
      expect(feature(all, "beta").criteria[0].testClaims.map(t => t.test)).toEqual(["test/beta.test.ts"]);
    });

    test("a test that loads the feature only through a type import is not that feature's test", () => {
      expect(alpha.tests.map(t => t.path)).not.toContain("test/types.test.ts");
      expect(alpha.criteria.map(c => c.id)).not.toContain("SC-9006");
    });
  });

  describe("tests", () => {
    test("a test loading a feature file directly, and one loading it through an import, both count, and each keeps how", () => {
      expect(alpha.tests.map(t => [t.path, t.via.file])).toEqual([
        ["test/alpha.test.ts", "lib/alpha.ts"],
        ["test/helper.test.ts", "lib/helper.ts"],
      ]);
      expect(alpha.tests.find(t => t.path === "test/helper.test.ts")!.via.reachedBy).toEqual({ from: "test/helper.test.ts", specifier: "../lib/helper" });
    });

    test("a feature nothing loads has no tests, so its absence is visible", () => {
      expect(feature(all, "orphan").tests).toEqual([]);
    });

    test("a test that is itself a file of the feature is not a test of it", () => {
      expect(feature(all, "self").tests).toEqual([]);
    });

    test("a test's import edge is generated-checked: computed here, nothing stored", () => {
      expect(alpha.tests.every(t => t.class === "generated-checked")).toBe(true);
    });
  });

  describe("ADRs, and the class of each row", () => {
    test("an ADR with a table row on a feature file is that feature's ADR, with its rows", () => {
      expect(alpha.adrs.map(a => [a.adr, a.rows.map(r => r.criterion)])).toEqual([
        ["docs/adr/ADR-900-alpha.md", ["SC-9001", "SC-9002"]],
        ["docs/adr/ADR-901-generated.md", ["SC-9005"]],
      ]);
    });

    test("a second criteria table in one ADR is said to be unread, and its rows are not linked", () => {
      expect(all.unmeasured).toContain("docs/adr/ADR-903-two-tables.md: has 2 criteria tables and only the first was read");
      expect(feature(all, "beta").criteria.map(c => c.id)).toContain("SC-9007");
      expect(feature(all, "beta").criteria.map(c => c.id)).not.toContain("SC-9008");
    });

    test("an ADR with no table links nothing", () => {
      expect(all.features.flatMap(f => f.adrs.map(a => a.adr))).not.toContain("docs/adr/ADR-902-prose.md");
    });

    test("a row in a document typed by hand is typed-by-hand", () => {
      expect(alpha.criteria.find(c => c.id === "SC-9001")!.adrRows[0].class).toBe("typed-by-hand");
    });

    test("a row in a generated document a test checks is generated-checked", () => {
      expect(alpha.criteria.find(c => c.id === "SC-9005")!.adrRows[0].class).toBe("generated-checked");
    });

    test("a row in a generated document nothing checks is typed-by-hand, not a sixth class", () => {
      const r = featureProof(
        plant({ ...FILES, "test/adr-fresh.test.ts": "export const x = 1;\n" }),
        FEATURES,
      );
      expect(feature(r, "alpha").criteria.find(c => c.id === "SC-9005")!.adrRows[0].class).toBe("typed-by-hand");
    });
  });

  describe("claims", () => {
    test("a spec's serves line links its criteria to a SUCCESS.md claim, keeping the line and the spec", () => {
      expect(alpha.claims).toEqual([
        {
          claim: 1,
          spec: "specs/X-SPEC.md",
          criteria: ["SC-9001", "SC-9002"],
          source: { path: "specs/X-SPEC.md", line: 2, text: "serves: 1, 99" },
          class: "typed-by-hand",
        },
      ]);
    });

    test("a number SUCCESS.md does not state is not a claim", () => {
      expect(all.features.flatMap(f => f.claims.map(c => c.claim))).not.toContain(99);
    });

    test("a feature none of whose criteria a serving spec declares has no claim", () => {
      expect(feature(all, "orphan").claims).toEqual([]);
    });

    test("a serves number SUCCESS.md does not state is said, not silently ignored", () => {
      expect(all.unmeasured).toContain("specs/X-SPEC.md: serves 99, which SUCCESS.md does not state as a claim, so it is linked to no claim");
    });

    test("without SUCCESS.md the claims are NOT MEASURED, not none", () => {
      const { "SUCCESS.md": _, ...rest } = FILES;
      const r = measured(plant(rest));
      expect(r.readings.claims.measured).toBe(false);
      expect(feature(r, "alpha").claims).toEqual([]);
    });
  });

  describe("mutation records", () => {
    test("a record whose guard is one of the feature's tests is linked, with the guard line", () => {
      expect(alpha.mutations).toEqual([
        { record: "reference/mutations/m1.md", test: "test/alpha.test.ts", source: { path: "reference/mutations/m1.md", line: 3, text: "**Guard:** `test/alpha.test.ts`" }, class: "typed-by-hand" },
        { record: "reference/mutations/m2.md", test: "test/helper.test.ts", source: { path: "reference/mutations/m2.md", line: 3, text: "**Guard:** test/beta.test.ts:12 and test/helper.test.ts" }, class: "typed-by-hand" },
      ]);
    });

    test("a guard naming a path with a line after it still finds its test", () => {
      expect(feature(all, "beta").mutations.map(m => m.test)).toEqual(["test/beta.test.ts"]);
    });

    test("a record with no Guard line is listed as unmeasured, never dropped", () => {
      expect(all.unmeasured.some(u => u.startsWith("reference/mutations/m3.md"))).toBe(true);
    });

    test("a Guard line naming no test path is listed as unmeasured, never dropped", () => {
      expect(all.unmeasured).toContain("reference/mutations/m4.md: its **Guard:** line names no test path, so it is linked to no test");
    });

    test("a guard naming a test that is not in the tree is listed as unmeasured", () => {
      expect(all.unmeasured).toContain("reference/mutations/m5.md: its guard test/gone.test.ts is not a test in test");
    });

    test("no mutation directory reads NOT MEASURED, not zero records", () => {
      const rest = Object.fromEntries(Object.entries(FILES).filter(([k]) => !k.startsWith("reference/mutations/")));
      const r = measured(plant(rest));
      expect(r.readings.mutations).toEqual({ measured: false, why: "reference/mutations does not exist, so no mutation record was read" });
      expect(feature(r, "alpha").mutations).toEqual([]);
    });

    test("the directory is the caller's to name", () => {
      const moved = Object.fromEntries(Object.entries(FILES).map(([k, v]) => [k.replace("reference/mutations/", "records/"), v]));
      const r = measured(plant(moved), { mutationsDir: "records" });
      expect(feature(r, "alpha").mutations.length).toBe(2);
    });
  });

  describe("what cannot be read is said", () => {
    test("no ADR directory is NOT MEASURED, and the ADR links are empty because nothing was read", () => {
      const rest = Object.fromEntries(Object.entries(FILES).filter(([k]) => !k.startsWith("docs/adr/")));
      const r = measured(plant(rest));
      expect(r.readings.adrs.measured).toBe(false);
      expect(feature(r, "alpha").adrs).toEqual([]);
    });

    test("no test directory is NOT MEASURED, and no feature claims a test", () => {
      const rest = Object.fromEntries(Object.entries(FILES).filter(([k]) => !k.startsWith("test/")));
      const r = measured(plant(rest));
      expect(r.readings.tests.measured).toBe(false);
      expect(feature(r, "alpha").tests).toEqual([]);
      expect(r.readings.mutations.measured).toBe(false);
    });

    test("a serves token that is not a number is named, not dropped", () => {
      const r = measured(plant({ ...FILES, "specs/X-SPEC.md": FILES["specs/X-SPEC.md"].replace("serves: 1, 99", "serves: 1, SC-8") }));
      expect(r.unmeasured).toContain('specs/X-SPEC.md: serves "SC-8", which is not a claim number, so it is linked to no claim');
    });

    test("an ADR Files cell spelled ./lib/alpha.ts still reaches alpha", () => {
      const adr = Object.entries(FILES).find(([k]) => k.startsWith("docs/adr/"))!;
      const r = measured(plant({ ...FILES, [adr[0]]: adr[1].replaceAll("lib/alpha.ts", "./lib/alpha.ts") }));
      expect(feature(r, "alpha").adrs.length).toBeGreaterThan(0);
    });
  });
});
