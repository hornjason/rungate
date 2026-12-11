/**
 * #4280: the ship pipeline's `workflows/ship.js contains [...]` criteria
 * stay retired.
 *
 * Covers CRC-M21 (CODE-REVIEW-CONVERGENCE-SPEC.md). #4288 swept the eight test
 * files that still claimed ten retired ids in a declaring position, so the
 * last CRC-M21 case below holds with no banked exceptions.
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
  /\b(?:workflows\/)?(?:ship|ship\.run|ship-and-hea[l]|batch-shi[p])\.js`?\s+(?:[A-Z]+ phase\s+)?(?:(?:must not|does not|not|and not)\s+)?contains?\b/i;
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

  test("CRC-M21: no ticked criterion says a ship workflow file contains something", () => {
    const ticked = lines.filter(l => l.ticked).map(l => `${l.specFile}::${l.id}`);
    expect(
      ticked,
      "a ticked criterion over a deleted file: untick it and add its row under Deliberately not adopted",
    ).toEqual([]);
  });

  test("CRC-M21: every unticked one has a row under Deliberately not adopted in its own spec", () => {
    const sections = new Map(specs.map(s => [s.file, notAdoptedSection(s.content)]));
    const missing = lines
      .filter(l => !l.ticked)
      .filter(l => !hasRowFor(sections.get(l.specFile) ?? "", l.id))
      .map(l => `${l.specFile}::${l.id}`);
    expect(missing, "retired with no recorded reason: add a row to its spec's Deliberately not adopted").toEqual([]);
  });

  // "<spec>::<id> @ <dir>/<file>": the key AND the file the claim sits in.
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

  test("CRC-M21: no file under test/ or gates/ claims a retired id in a declaring position", () => {
    expect(
      stillClaimed(),
      "a test claims a retired criterion in a declaring position: move the id out of it " +
        "(.claude/rules/claiming-sc-coverage.md) or delete the test",
    ).toEqual([]);
  });

  // findTestFilesForSCs drops every site of an id that has an unrun (test.todo
  // or test.skip) title, so the case above cannot see a claim beside one. This reads the
  // todo titles itself, so a retired id named in one is not a blind spot.
  test("CRC-M21: no unrun (todo or skip) title names a retired id", () => {
    const ids = [...new Set(lines.map(l => l.id))];
    const walk = (d: string): string[] =>
      readdirSync(d, { withFileTypes: true }).flatMap(e =>
        e.isDirectory() ? walk(join(d, e.name)) : e.name.endsWith(".ts") ? [join(d, e.name)] : [],
      );
    const out: string[] = [];
    for (const dir of ["test", "gates"]) {
      for (const f of walk(join(REPO, dir))) {
        const src = readFileSync(f, "utf-8");
        for (const m of src.matchAll(/\.(?:todo|skip)\(\s*["'`]([^"'`]*)["'`]/g)) {
          for (const id of ids) {
            if (new RegExp(`(^|[^A-Za-z0-9-])${id}(?![A-Za-z0-9-])`).test(m[1]!)) out.push(`${id} @ ${f.slice(REPO.length + 1)}`);
          }
        }
      }
    }
    expect(out.sort(), "a todo title names a retired id: take the id out of the title").toEqual([]);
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
