/**
 * #2942: the names COMP-7's retirement (#2939) deleted stay deleted.
 *
 * `BashToolGuard` (also spelt `bash-tool-guard`) and `lib/bash-file-read` no
 * longer exist. A comment that
 * cites either points a reader at nothing, so a scan of `lib/`, `hooks/` and
 * `test/` requires zero hits outside a short allow-list. Every entry says why
 * its file may name the retired thing, and carries the number of lines it may
 * hold: a new hit in an allowed file fails rather than hiding behind the
 * file's entry. `reference/` and `docs/` are not scanned: they are history.
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "fs";
import { join, relative } from "path";

const ROOT = join(import.meta.dir, "..");
const SCANNED = ["lib", "hooks", "test", "workflows", "scripts"];
const RETIRED = /BashToolGuard|bash-tool-guard|bash-file-read/i;

interface Allowed {
  /** Lines in the file that may match. */
  max: number;
  reason: string;
}

const ALLOWED: Record<string, Allowed> = {
  "test/retired-names.test.ts": {
    max: 2,
    reason: "this file defines the pattern and names it in its own docblock",
  },
  "test/comp-7-retired.test.ts": {
    max: 4,
    reason: "#2939's own proof that COMP-7 is registered, scaffolded and graded nowhere",
  },
  "lib/harness-project.ts": {
    max: 1,
    reason: "a retirement note: says where the helper was lifted from",
  },
  "lib/top-level-cd.ts": {
    max: 3,
    reason: "retirement notes: why this parser is not the retired guard's",
  },
  "test/cd-guard-mode.test.ts": {
    max: 1,
    reason: "a retirement note: the guard's original caller",
  },
  "test/permissions-deny.test.ts": {
    max: 1,
    reason: "a retirement note: what handled `head` until #2939",
  },
  "test/hook-registration-reconciler.test.ts": {
    max: 2,
    reason: "a dated history record (until #479) and a retirement note (#2939)",
  },
  "test/config-single-layout.test.ts": {
    max: 1,
    reason: "a dated history record: which test stopped needing a fixture",
  },
  "test/hook-traceability.test.ts": {
    max: 1,
    reason: "a dated history record of which hooks had a spec row",
  },
};

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(ts|tsx|js|json|md)$/.test(name)) out.push(p);
  }
  return out;
}

function hits(): Map<string, number[]> {
  const found = new Map<string, number[]>();
  for (const d of SCANNED) {
    for (const file of walk(join(ROOT, d))) {
      const lines = readFileSync(file, "utf-8").split("\n");
      lines.forEach((line, i) => {
        if (!RETIRED.test(line)) return;
        const rel = relative(ROOT, file);
        found.set(rel, [...(found.get(rel) ?? []), i + 1]);
      });
    }
  }
  return found;
}

describe("#2942: retired names (COMP-7)", () => {
  const found = hits();

  test("no file outside the allow-list names a retired guard", () => {
    const stray = [...found.entries()]
      .filter(([f]) => !(f in ALLOWED))
      .map(([f, ls]) => `${f}:${ls.join(",")}`);
    expect(stray).toEqual([]);
  });

  test("an allowed file holds exactly the lines its entry states", () => {
    const over = Object.entries(ALLOWED)
      .filter(([f, a]) => (found.get(f)?.length ?? 0) !== a.max)
      .map(([f, a]) => `${f}: ${found.get(f)?.length} !== ${a.max}`);
    expect(over).toEqual([]);
  });

  test("every allow-list entry still has a hit and gives a reason", () => {
    for (const [f, a] of Object.entries(ALLOWED)) {
      expect(a.reason.length).toBeGreaterThan(10);
      expect(found.get(f)?.length ?? 0).toBeGreaterThan(0);
    }
  });
});
