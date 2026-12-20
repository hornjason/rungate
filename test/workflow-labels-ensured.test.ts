/**
 * workflow-labels-ensured.test.ts — every label a generated workflow reads is
 * one the scaffold makes (#4970). This issue serves no criterion.
 *
 * On 2026-12-20 the owner's `ai-review-override` label edit on a fleetglass
 * pull request failed with "label not found": the generated `ai-review.yml`
 * reads that label and nothing made it. `scaffold --board` made only the three
 * board labels, so a consumer could lack a label its own workflows test.
 *
 * The test scaffolds a bare project, reads the workflow text the generators
 * wrote, and takes every label name the text reads. Each must be in the list
 * `ensureLabels` is given. It reads the text rather than the generators'
 * constants, so a workflow that starts reading a new label fails here without
 * anyone remembering to add the name.
 */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureLabels, ensuredLabelsFor, type LabelApi, type SetupLabel } from "../lib/board-init";
import { CONSUMER_LABEL } from "../lib/consumer-triage";
import { AI_REVIEW_OVERRIDE_LABEL } from "../lib/scaffold/ai-review-step";

setDefaultTimeout(60_000);

const ROOT = join(import.meta.dir, "..");

/** The shapes a generated workflow reads a label name in. */
const READS: readonly RegExp[] = [
  /labels\.\*\.name,\s*'([^']+)'/g,
  /label\.name\s*==\s*'([^']+)'/g,
  /label\.name\s*==\s*\\?"([^"\\]+)\\?"/g,
  /index\(\\?"([^"\\]+)\\?"\)/g,
  /--add-label\s+([A-Za-z0-9_-]+)/g,
];

/** Every label name `text` reads, by any of the shapes above. */
export function labelReads(text: string): string[] {
  const out = new Set<string>();
  for (const re of READS) for (const m of text.matchAll(re)) out.add(m[1]);
  return [...out];
}

let dir = "";
let workflows: { file: string; text: string }[] = [];

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "wf-labels-"));
  Bun.spawnSync(["git", "init", "-q", dir]);
  writeFileSync(join(dir, "package.json"), '{"name":"x","type":"module"}\n');
  const r = Bun.spawnSync(["bun", join(ROOT, "scripts", "scaffold-project.ts"), dir, "--fix"], { stdout: "pipe", stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(`scaffold failed: ${r.stderr.toString()}`);
  const wd = join(dir, ".github", "workflows");
  workflows = readdirSync(wd).filter(f => f.endsWith(".yml")).map(file => ({ file, text: readFileSync(join(wd, file), "utf8") }));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("#4970: the scaffold ensures every label its generated workflows read", () => {
  test("the scaffold wrote the workflows that read the two labels that were missing", () => {
    const reads = new Set(workflows.flatMap(w => labelReads(w.text)));
    expect(reads.has(AI_REVIEW_OVERRIDE_LABEL)).toBe(true);
    expect(reads.has(CONSUMER_LABEL)).toBe(true);
  });

  test("every label a generated workflow reads is in the list ensureLabels is given", () => {
    const ensured = new Set(ensuredLabelsFor({}).map(l => l.name.toLowerCase()));
    const missing: string[] = [];
    for (const w of workflows) for (const n of labelReads(w.text)) if (!ensured.has(n.toLowerCase())) missing.push(`${n} (read by ${w.file})`);
    expect(missing).toEqual([]);
  });

  test("the reader finds a label in each shape it claims to read", () => {
    expect(labelReads("contains(github.event.pull_request.labels.*.name, 'a-b')")).toEqual(["a-b"]);
    expect(labelReads("github.event.label.name == 'c-d'")).toEqual(["c-d"]);
    expect(labelReads('select(.event == \\"unlabeled\\" and .label.name == \\"e-f\\")')).toEqual(["e-f"]);
    expect(labelReads('[.labels[].name] | index("g-h")')).toEqual(["g-h"]);
    expect(labelReads("gh issue edit 3 --add-label i-j")).toEqual(["i-j"]);
  });

  test("a label already on the repository is left as it is, and a missing one is made with its colour", async () => {
    const have = new Map<string, SetupLabel>([[AI_REVIEW_OVERRIDE_LABEL, { name: AI_REVIEW_OVERRIDE_LABEL, color: "000000", description: "hand-made" }]]);
    const creates: SetupLabel[] = [];
    const api: LabelApi = {
      hasLabel: async (_r, n) => have.has(n),
      createLabel: async (_r, l) => { creates.push(l); have.set(l.name, l); },
    };
    const r = await ensureLabels(api, "o/n", ensuredLabelsFor({}), true);
    expect(r.present).toContain(AI_REVIEW_OVERRIDE_LABEL);
    expect(r.created).toContain(CONSUMER_LABEL);
    expect(creates.map(c => c.name)).not.toContain(AI_REVIEW_OVERRIDE_LABEL);
    expect(have.get(AI_REVIEW_OVERRIDE_LABEL)!.color).toBe("000000");
    const made = creates.find(c => c.name === CONSUMER_LABEL)!;
    expect(made.color).toMatch(/^[0-9A-Fa-f]{6}$/);
    expect(made.description).not.toBe("");
  });
});
