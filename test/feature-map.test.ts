/**
 * Covers SC-2815 (SCAFFOLD-DECOMPOSITION-SPEC.md): `rungate feature-map`
 * renders one self-contained page, an overview of sources, features and
 * consumers where each node opens a drill-down card, and refuses to render a
 * card whose derived count disagrees with the rows it lists (ADR-028, #2892).
 *
 * One planted repository, one manifest, the real script spawned. The
 * criterion ids in it are fixture ids (9000 and up), so they tick nothing.
 */
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";

import { buildModel, cardCountViolations, renderFeatureMap, FeatureMapRefusal } from "../scripts/feature-map";
import { featureProof } from "../lib/feature-proof";
import { featureManifestSchema } from "../lib/feature-manifest";
import { scScanTestTimeout } from "./helpers/sc-scan-budget";

setDefaultTimeout(scScanTestTimeout());

const SCRIPT = join(import.meta.dir, "..", "scripts", "feature-map.ts");
const scratch = mkdtempSync(join(tmpdir(), "rungate-2892-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const HEADER = "| Criterion | Outcome | Files | Milestone | Blocked by |\n|---|---|---|---|---|";

const MANIFEST = {
  schema: "rungate.feature-manifest/v1",
  generatedBy: "bun scripts/gen-manifest.ts",
  features: [
    { name: "alpha", summary: "Alpha lists things <b>bold</b>.", entryFiles: ["lib/alpha.ts"], sources: ["feed"] },
    { name: "beta", summary: "Beta has no tests.", entryFiles: ["lib/beta.ts"], sources: ["feed"] },
  ],
  sources: [{ name: "feed", kind: "api" }],
  consumers: [{ name: "dashboard", uses: ["alpha", "beta"] }],
};

const FILES: Record<string, string> = {
  "lib/alpha.ts": 'import { helper } from "./helper";\nexport const alpha = helper();\n',
  "lib/helper.ts": "export const helper = () => 1;\n",
  "lib/beta.ts": "export const beta = 2;\n",
  "docs/adr/ADR-900-alpha.md": `# ADR-900\n\n${HEADER}\n| SC-9001 | alpha is tested | lib/alpha.ts | — | — |\n| SC-9002 | alpha is never tested | lib/helper.ts | — | — |\n`,
  "test/alpha.test.ts": 'import { alpha } from "../lib/alpha";\nimport { test } from "bun:test";\n\ntest("SC-9001: alpha works", () => alpha);\n',
  "feature-manifest.json": JSON.stringify(MANIFEST, null, 2),
};

function plant(files: Record<string, string>): string {
  const root = mkdtempSync(join(scratch, "repo-"));
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  return root;
}

function run(root: string, ...args: string[]) {
  const r = Bun.spawnSync(["bun", SCRIPT, "--project-root", root, ...args], { stdout: "pipe", stderr: "pipe" });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}

const cardOf = (page: string, id: string) => page.match(new RegExp(`<section class="card" id="${id}">[\\s\\S]*?</section>`))?.[0] ?? "";
const listed = (card: string, label: string) => {
  const m = card.match(new RegExp(`<h3 data-count="(\\d+)">${label} [\\s\\S]*?</h3>(<ul>[\\s\\S]*?</ul>)?`));
  return { count: Number(m?.[1] ?? NaN), rows: (m?.[2]?.match(/<li>/g) ?? []).length };
};

describe("SC-2815: one self-contained page, an overview and a card per node, and no card whose count disagrees with its rows", () => {
  const root = plant(FILES);
  const first = run(root);

  test("the page is one document with nothing it must fetch", () => {
    expect(first.code).toBe(0);
    expect(first.out.startsWith("<!doctype html>")).toBe(true);
    expect(first.out).not.toMatch(/<script|<link|<img|<iframe|\ssrc=|@import|url\(/i);
    expect(first.out).not.toMatch(/\{\{[A-Z_]+\}\}/);
  });

  test("the overview has a node for every source, feature and consumer, and each node opens a card that exists", () => {
    const overview = first.out.match(/<div id="overview">([\s\S]*?)<\/div>\n/)?.[1] ?? "";
    const targets = [...overview.matchAll(/<a class="node (\w+)" href="#([^"]+)">([^<]+)<\/a>/g)].map(m => [m[1], m[2], m[3]]);
    expect(targets).toEqual([
      ["source", "s-feed", "feed"],
      ["feature", "f-alpha", "alpha"],
      ["feature", "f-beta", "beta"],
      ["consumer", "c-dashboard", "dashboard"],
    ]);
    for (const [, id] of targets) expect(cardOf(first.out, id)).not.toBe("");
  });

  test("a feature's card shows its intended state escaped, and every section's count equals the rows listed", () => {
    const card = cardOf(first.out, "f-alpha");
    expect(card).toContain("Alpha lists things &lt;b&gt;bold&lt;/b&gt;.");
    expect(card).not.toContain("<b>bold</b>");
    for (const label of ["Sources", "Consumers", "Files", "Tests", "ADR rows", "Criteria", "Gaps"]) {
      const { count, rows } = listed(card, label);
      expect([label, rows]).toEqual([label, count]);
    }
    // The planted rows, by number: two files, one test, two ADR rows, two criteria.
    expect(listed(card, "Files")).toEqual({ count: 2, rows: 2 });
    expect(listed(card, "Tests")).toEqual({ count: 1, rows: 1 });
    expect(listed(card, "ADR rows")).toEqual({ count: 2, rows: 2 });
    expect(listed(card, "Criteria")).toEqual({ count: 2, rows: 2 });
  });

  test("every row that came from a document names the row it came from, and the class of the link", () => {
    const card = cardOf(first.out, "f-alpha");
    expect(card).toContain("docs/adr/ADR-900-alpha.md:5");
    expect(card).toContain('<span class="class">typed-by-hand</span>');
  });

  test("a gap is a row: the untested criterion and a feature no test loads, and live status is 'not measured'", () => {
    const alpha = cardOf(first.out, "f-alpha");
    expect(alpha).toContain("SC-9002 has an ADR row for this feature and no test claims it");
    expect(alpha).toContain("live status: not measured");
    expect(cardOf(first.out, "f-beta")).toContain("no test loads any of this feature&#39;s files");
  });

  test("source and consumer cards list the features they connect to, each a link to its card", () => {
    expect(cardOf(first.out, "s-feed")).toContain('<a href="#f-alpha">alpha</a>');
    expect(cardOf(first.out, "c-dashboard")).toContain('<a href="#f-beta">beta</a>');
    expect(listed(cardOf(first.out, "c-dashboard"), "Features it uses")).toEqual({ count: 2, rows: 2 });
  });

  test("a card whose count disagrees with its rows is not rendered, and neither is the page", () => {
    const parsed = featureManifestSchema.parse(MANIFEST);
    const model = buildModel(parsed, featureProof(root, parsed.features), []);
    expect(cardCountViolations(model.cards)).toEqual([]);
    const template = "{{GENERATED_BY}}{{OVERVIEW}}{{NOT_MEASURED}}{{CARDS}}";
    expect(renderFeatureMap(model, template)).toContain("f-alpha");

    const tests = model.cards[0].sections.find(s => s.key === "tests")!;
    tests.count += 1; // the card now claims a test it does not list
    expect(cardCountViolations(model.cards)).toEqual(["feature 'alpha': Tests counts 2 and lists 1 row(s)"]);
    expect(() => renderFeatureMap(model, template)).toThrow(FeatureMapRefusal);
    expect(() => renderFeatureMap(model, template)).toThrow("Tests counts 2 and lists 1");
  });

  test("the ADR count is read from the criteria's rows, so a proof that lists fewer ADR rows than its criteria hold is refused", () => {
    const parsed = featureManifestSchema.parse(MANIFEST);
    const reading = featureProof(root, parsed.features);
    const alpha = reading.features.find(f => f.feature === "alpha")!;
    expect(alpha.adrs[0].rows.length).toBe(2);
    alpha.adrs[0].rows.pop(); // the ADR view loses a row the criteria view still holds
    const model = buildModel(parsed, reading, []);
    expect(cardCountViolations(model.cards)).toEqual(["feature 'alpha': ADR rows counts 2 and lists 1 row(s)"]);
  });

  test("a source's and a consumer's count is read from the feature cards that list it", () => {
    const parsed = featureManifestSchema.parse(MANIFEST);
    const model = buildModel(parsed, featureProof(root, parsed.features), []);
    const count = (id: string) => model.cards.find(c => c.id === id)!.sections[0].count;
    expect([count("s-feed"), count("c-dashboard")]).toEqual([2, 2]);
  });

  test("a repeated uses entry is one row, a status endpoint is still 'not measured', and an unread test tree is not 'no test'", () => {
    const m = featureManifestSchema.parse({
      ...MANIFEST,
      features: [{ ...MANIFEST.features[0], sources: ["feed", "feed"], statusEndpoint: "https://example.com/status" }, MANIFEST.features[1]],
      consumers: [{ name: "dashboard", uses: ["alpha", "alpha", "beta"] }],
    });
    const reading = featureProof(root, m.features);
    const rows = (model: ReturnType<typeof buildModel>, id: string, key: string) =>
      model.cards.find(c => c.id === id)!.sections.find(x => x.key === key)!.rows.map(r => r.text);
    const model = buildModel(m, reading, []);
    expect(cardCountViolations(model.cards)).toEqual([]);
    expect(rows(model, "c-dashboard", "features")).toEqual(["alpha", "beta"]);
    expect(rows(model, "f-alpha", "sources")).toEqual(["feed"]);
    expect(rows(model, "f-alpha", "gaps")).toContain("live status: not measured (the page reads no status endpoint)");
    const unread = { ...reading, readings: { ...reading.readings, tests: { measured: false, why: "no test/ directory" } } };
    const gaps = rows(buildModel(m, unread, []), "f-beta", "gaps");
    expect(gaps).toContain("tests were not read, so no test is shown");
    expect(gaps).not.toContain("no test loads any of this feature's files");
    expect(gaps.some(g => g.includes("no test claims it"))).toBe(false);
    const html = renderFeatureMap(buildModel(m, unread, []), "{{GENERATED_BY}}{{OVERVIEW}}{{NOT_MEASURED}}{{CARDS}}");
    expect(cardOf(html, "f-alpha")).toContain('<h3 data-count="not read">Tests <span class="n">not read</span>');
    expect(html).toContain("not read tests");
    expect(cardOf(html, "f-alpha")).toContain('<h3 data-count="not read">Criteria');
    // the same rule for every section whose reading was not taken, not only the one a review named
    const none = { measured: false, why: "x" };
    const dark = { ...reading, readings: { ...reading.readings, claims: none, mutations: none, adrs: none } };
    const card = cardOf(renderFeatureMap(buildModel(m, dark, []), "{{CARDS}}"), "f-alpha");
    for (const label of ["SUCCESS.md claims", "Mutation records", "ADR rows", "Criteria"]) expect(card).toContain(`<h3 data-count="not read">${label}`);
  });

  test("--manifest takes an absolute path", () => {
    const elsewhere = plant({ "m.json": JSON.stringify(MANIFEST) });
    const r = run(root, "--manifest", join(elsewhere, "m.json"));
    expect(r.code).toBe(0);
    expect(r.out).toContain("f-alpha");
  });

  test("a refused manifest exits 1 and prints no page; a missing one does too; a bad argument exits 2", () => {
    const gone = plant({ ...FILES, "feature-manifest.json": JSON.stringify({ ...MANIFEST, features: [{ ...MANIFEST.features[0], entryFiles: ["lib/nope.ts"] }, MANIFEST.features[1]] }) });
    const refused = run(gone);
    expect(refused.code).toBe(1);
    expect(refused.out).toBe("");
    expect(refused.err).toContain("lib/nope.ts");

    const missing = run(root, "--manifest", "no-such.json");
    expect([missing.code, missing.out]).toEqual([1, ""]);
    expect(missing.err).toContain("cannot read the manifest");

    expect(run(root, "--bogus").code).toBe(2);
  });

  test("a manifest that names a page the code map was not read for is rendered, with the page said to be unmeasured", () => {
    const paged = plant({
      ...FILES,
      "feature-manifest.json": JSON.stringify({ ...MANIFEST, features: [{ ...MANIFEST.features[0], pages: ["/alpha"] }, MANIFEST.features[1]] }),
    });
    const r = run(paged);
    expect(r.code).toBe(0);
    expect(r.out).toContain("<h2>Not measured</h2>");
    expect(r.out).toContain("1 page(s) not checked");
  });
});
