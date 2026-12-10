/**
 * #4280: the ship pipeline's `workflows/ship.js contains [...]` criteria
 * stay retired. The criterion this serves is the one in CODE-REVIEW-CONVERGENCE-SPEC.md
 * numbered CRC-M21, and this file does NOT claim it yet: eight surviving test
 * files still claim ten retired ids in a declaring position (RESIDUAL_CLAIMS
 * below). The residual sweep ADR-051 files separately empties that list; the
 * change that does adds the declaring claim here and ticks the criterion.
 *
 * ADR-051 deleted `workflows/ship.js` and its siblings. A criterion that says
 * the file contains a string can no longer be true, so each one is unticked,
 * its proving test is gone with the file it read, and its reason is kept in a
 * row under "Deliberately not adopted" in the spec that held it. This reads
 * the real `specs/`, `test/` and `gates/` trees, never a copy, and names what
 * is wrong by id.
 *
 * A line that is SUPERSEDED and quotes the old text after "was" reads no file
 * and is not a criterion that says the file contains anything.
 */

import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { readdirSync, readFileSync } from "fs";
import { join } from "path";

import { buildScRegistry, isTemplateSpec, parseScDeclarations } from "../lib/sc-ids";
import { scScanTestTimeout } from "./helpers/sc-scan-budget";
import {
  authoredSpecs,
  findTestFilesForSCs,
  scopedKey,
} from "../scripts/sync-sc-status";

setDefaultTimeout(scScanTestTimeout());

const REPO = join(import.meta.dir, "..");
const SPECS = join(REPO, "specs");

export interface RetiredLine {
  specFile: string;
  id: string;
  ticked: boolean;
  text: string;
}

const CRITERION = /^\s*- \[([ xX])\] ([A-Za-z0-9][A-Za-z0-9._-]*): (.*)$/;
// `workflows/ship.js contains [`, `workflows/ship.js not contains [`,
// `workflows/ship.js must NOT contain [`, `workflows/ship.js GRADE phase does
// not contain [`, and the same for the three sibling files.
const SAYS_CONTAINS =
  /\b(?:workflows\/)?(?:ship|ship\.run|ship-and-heal|batch-ship)\.js`?\s+(?:[A-Z]+ phase\s+)?(?:(?:must not|does not|not|and not)\s+)?contains?\b/i;
const SUPERSEDED = /^SUPERSEDED by\b/;

/** Every criterion line in `content` that says a ship workflow file contains something. */
export function shipContainsLines(specFile: string, content: string): RetiredLine[] {
  const out: RetiredLine[] = [];
  for (const line of content.split("\n")) {
    const m = CRITERION.exec(line);
    if (!m) continue;
    const text = m[3];
    if (SUPERSEDED.test(text)) continue;
    // The criterion that defines the rule quotes the form; it is not an instance of it.
    if (m[2] === "CRC-M21") continue;
    if (!SAYS_CONTAINS.test(text)) continue;
    out.push({ specFile, id: m[2], ticked: m[1] !== " ", text });
  }
  return out;
}

/** The text under a "Deliberately not adopted" heading, up to the next heading of its level or above. */
export function notAdoptedSection(content: string): string {
  const lines = content.split("\n");
  const start = lines.findIndex(l => /^#{2,6}\s+Deliberately not adopted\b/.test(l));
  if (start < 0) return "";
  const level = /^(#+)/.exec(lines[start])![1].length;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    const h = /^(#+)\s/.exec(lines[i]);
    if (h && h[1].length <= level) {
      end = i;
      break;
    }
  }
  return lines.slice(start + 1, end).join("\n");
}

/** Whether a "Deliberately not adopted" section holds a row whose first cell opens with `id`. */
export function hasRowFor(section: string, id: string): boolean {
  const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^\\|\\s*\\**${escaped}\\b`, "m").test(section);
}

function readSpecs(): Array<{ file: string; content: string }> {
  return readdirSync(SPECS, { recursive: true, encoding: "utf-8" })
    .filter((f): f is string => typeof f === "string" && f.endsWith(".md"))
    .map(f => ({ file: f, content: readFileSync(join(SPECS, f), "utf-8") }));
}

describe("the ship criteria stay retired (#4280)", () => {
  const specs = authoredSpecs(readSpecs());
  const lines = specs.flatMap(s => shipContainsLines(s.file, s.content));

  test("the reading finds the retired criteria, so the cases below are not vacuous", () => {
    expect(lines.length, "no criterion says a ship workflow file contains anything").toBeGreaterThan(70);
  });

  test("no ticked criterion says a ship workflow file contains something", () => {
    const ticked = lines.filter(l => l.ticked).map(l => `${l.specFile}::${l.id}`);
    expect(
      ticked,
      "a ticked criterion over a deleted file: untick it and add its row under Deliberately not adopted",
    ).toEqual([]);
  });

  test("every unticked one has a row under Deliberately not adopted in its own spec", () => {
    const sections = new Map(specs.map(s => [s.file, notAdoptedSection(s.content)]));
    const missing = lines
      .filter(l => !l.ticked)
      .filter(l => !hasRowFor(sections.get(l.specFile) ?? "", l.id))
      .map(l => `${l.specFile}::${l.id}`);
    expect(missing, "retired with no recorded reason: add a row to its spec's Deliberately not adopted").toEqual([]);
  });

  // The files under test/ and gates/ that still claim a retired id in a declaring
  // position, found by #4280 after #4219 and left to ADR-051's residual sweep (the
  // issue says not to widen into it). Both ways: a new claim fails, and so does an
  // entry nobody claims any more. Empty this, then claim the criterion here and tick it.
  const RESIDUAL_CLAIMS: string[] = [
    "HARNESS-GATES.md::SC-1469 @ test/audit-specs-lossless.test.ts",
    "HARNESS-STANDARD.md::SC-543 @ test/sc-drift.test.ts",
    "HARNESS-STANDARD.md::SC-589 @ test/record-build-commit.test.ts",
    "HARNESS-STANDARD.md::SC-621 @ test/harness-standard-security.test.ts",
    "HARNESS-STANDARD.md::SC-629 @ test/unit/test-suite-guard.test.ts",
    "HARNESS-STANDARD.md::SC-642 @ test/test-suite-budget.test.ts",
    "HARNESS-STANDARD.md::SC-643 @ test/test-suite-budget.test.ts",
    "HARNESS-STANDARD.md::SC-644 @ test/test-suite-budget.test.ts",
    "HARNESS-STANDARD.md::SC-867 @ test/stale-fail-rereview.test.ts",
    "HARNESS-STANDARD.md::SC-871 @ test/prior-work-detection.test.ts",
  ];

  // "<spec>::<id> @ <dir>/<file>": the key AND the file, so a new file claiming an
  // already-banked id is a fresh claim, not the banked one.
  const stillClaimed = () => {
    const retired = new Set(lines.map(l => scopedKey(l.specFile, l.id)));
    const declarations = specs
      .filter(s => !isTemplateSpec(s.file))
      .flatMap(s => parseScDeclarations(s.content, s.file));
    const reg = buildScRegistry(specs);
    const out: string[] = [];
    for (const dir of ["test", "gates"]) {
      const credits = findTestFilesForSCs(declarations, reg, join(REPO, dir));
      for (const [file, cs] of credits) {
        for (const c of cs) {
          const k = scopedKey(c.specFile, c.id);
          if (retired.has(k)) out.push(`${k} @ ${dir}/${file}`);
        }
      }
    }
    return [...new Set(out)].sort();
  };

  test("no file under test/ or gates/ claims a retired id beyond the banked residual", () => {
    const fresh = stillClaimed().filter(k => !RESIDUAL_CLAIMS.includes(k));
    expect(
      fresh,
      "a test claims a retired criterion in a declaring position: move the id out of it " +
        "(.claude/rules/claiming-sc-coverage.md) or delete the test; do not add it to RESIDUAL_CLAIMS",
    ).toEqual([]);
  });

  test("the banked residual carries no slack: each entry is still claimed", () => {
    const still = new Set(stillClaimed());
    const slack = RESIDUAL_CLAIMS.filter(k => !still.has(k));
    expect(slack, "no longer claimed: delete these from RESIDUAL_CLAIMS in the same change").toEqual([]);
  });

  describe("planted", () => {
    const SPEC =
      "## Success Criteria\n\n" +
      "- [x] SC-9001: workflows/ship.js contains [alpha] — a reason\n" +
      "- [ ] SC-9002: workflows/ship.js not contains [beta] — a reason\n" +
      "- [ ] SC-9003: workflows/ship.run.js must NOT contain [gamma] — a reason\n" +
      "- [ ] SC-9004: workflows/ship.js GRADE phase does not contain [delta] — a reason\n" +
      '- [x] SC-9005: SUPERSEDED by SC-9002 — was "workflows/ship.js contains [eps]"\n' +
      "- [ ] SC-9006: lib/x.ts contains [zeta] — not a ship file\n\n" +
      "## Deliberately not adopted\n\n" +
      "| Criterion | Reason in full |\n|---|---|\n" +
      "| SC-9002 — `workflows/ship.js` not contains `beta` | retired |\n\n" +
      "## After\n\n| SC-9003 — outside the section | x |\n";

    test("a re-ticked criterion, a bare-superseded one and a non-ship one are told apart", () => {
      const got = shipContainsLines("S.md", SPEC);
      expect(got.map(l => `${l.id}:${l.ticked}`)).toEqual([
        "SC-9001:true",
        "SC-9002:false",
        "SC-9003:false",
        "SC-9004:false",
      ]);
    });

    test("a row counts only inside the section, and only for its own id", () => {
      const section = notAdoptedSection(SPEC);
      expect(hasRowFor(section, "SC-9002")).toBe(true);
      expect(hasRowFor(section, "SC-9003")).toBe(false);
      expect(hasRowFor("| SC-90021 — a longer id | x |", "SC-9002")).toBe(false);
    });
  });
});
