/**
 * CRC-M20 (specs/CODE-REVIEW-CONVERGENCE-SPEC.md, ADR-051, #4293): the ship
 * pipeline is retired.
 *
 * Three things have to hold, and each is a case below:
 *   1. the five pipeline files do not exist;
 *   2. `lib/ship-mode.ts` has no `"harness"` mode, and a config that still
 *      says it is refused by name;
 *   3. no tracked file outside `docs/adr`, `docs/research` and `reference`
 *      names the launch build script, `ship-and-heal`, `batch-ship` or the
 *      `Skill("ship-issue")` call, except a retired criterion line, the
 *      criterion's own text, and the few lines the allow-list below carries.
 * And every lane gate ADR-051 Decision 3 lists still exists.
 *
 * The allow-list is a ceiling per file, not a pass: a new hit in an allowed
 * file fails, and an entry whose file no longer hits fails too, so the list
 * only shrinks.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "fs";
import { join } from "path";
import { SHIP_MODES, resolveShipPolicy } from "../lib/ship-mode";

const ROOT = join(import.meta.dir, "..");

// The names are built from parts so this file does not name them whole: the
// scan below would otherwise have to allow itself.
const PIPELINE_FILES = [
  ["workflows", "ship.js"],
  ["workflows", "ship.run.js"],
  ["workflows", ["ship", "and", "heal.js"].join("-")],
  ["workflows", ["batch", "ship.js"].join("-")],
  ["scripts", ["build", "workflow", "launch.ts"].join("-")],
].map(parts => parts.join("/"));

const RETIRED_NAME = new RegExp(
  [
    ["build", "workflow", "launch"].join("-"),
    ["ship", "and", "heal"].join("-"),
    ["batch", "ship"].join("-"),
    `Skill\\("ship${"-"}issue"\\)`,
  ].join("|"),
);

const EXEMPT_DIRS = ["docs/adr/", "docs/research/", "reference/"];

/**
 * A line that is a retired criterion, or the row that says why it was
 * retired, or CRC-M20's and CRC-M21's own text.
 */
const RETIRED_CRITERION_LINE =
  /\bRETIRED\b|[Rr]etired by ADR-051|^- (?:\[[ xX]\] |\*\*)CRC-M2[01]\b/;

/** Lines that may name a retired thing, per file, with the reason. */
const ALLOWED: Record<string, { max: number; reason: string }> = {};

function trackedFiles(): string[] {
  const r = Bun.spawnSync(["git", "ls-files", "-z"], { cwd: ROOT });
  return r.stdout
    .toString()
    .split("\0")
    .filter(f => f && !EXEMPT_DIRS.some(d => f.startsWith(d)))
    .filter(f => existsSync(join(ROOT, f)))
    .filter(f => !/\.(png|jpg|jpeg|gif|ico|woff2?|zip|gz|tgz|lock|lockb)$/i.test(f));
}

function hits(): Map<string, number[]> {
  const found = new Map<string, number[]>();
  for (const f of trackedFiles()) {
    let text: string;
    try {
      text = readFileSync(join(ROOT, f), "utf-8");
    } catch {
      continue;
    }
    text.split("\n").forEach((line, i) => {
      if (!RETIRED_NAME.test(line)) return;
      if (f.startsWith("specs/") && RETIRED_CRITERION_LINE.test(line)) return;
      const at = found.get(f) ?? [];
      at.push(i + 1);
      found.set(f, at);
    });
  }
  return found;
}

describe("CRC-M20: the ship pipeline is retired (ADR-051)", () => {
  test("the five pipeline files do not exist", () => {
    expect(PIPELINE_FILES.filter(p => existsSync(join(ROOT, p)))).toEqual([]);
  });

  test('lib/ship-mode.ts has no "harness" mode, and a config that says it is refused by name', () => {
    expect([...SHIP_MODES]).toEqual(["direct"]);
    expect(() => resolveShipPolicy({ ship: { mode: "harness", since: "2026-01-01", reason: "x" } }))
      .toThrow(/"harness".*retired/s);
  });

  test("no tracked file outside docs/adr, docs/research and reference names a retired launch path", () => {
    const found = hits();
    const over: string[] = [];
    for (const [file, lines] of found) {
      const allowed = ALLOWED[file]?.max ?? 0;
      if (lines.length > allowed) over.push(`${file}: ${lines.length} line(s) (allowed ${allowed}) at ${lines.join(", ")}`);
    }
    expect(over, "name a retired thing only in a retired criterion line or an allow-list entry").toEqual([]);
  });

  test("every allow-list entry still has a hit to allow", () => {
    const found = hits();
    const stale = Object.keys(ALLOWED).filter(f => !found.has(f));
    expect(stale, "an entry whose file no longer names a retired thing is deleted").toEqual([]);
  });

  test("every lane gate ADR-051 Decision 3 lists still exists", () => {
    const gates = [
      "lib/scaffold/ai-review-step.ts",
      "lib/scaffold/ai-review-answered-workflow.ts",
      "scripts/audit-closing-references.ts",
      "lib/pre-pr-evidence.ts",
      "templates/process/work-loop.md",
      "lib/ship-mode.ts",
      "scripts/verify-merge-ref.ts",
      "scripts/pr-wait.ts",
      ".github/workflows/ci.yml",
      ".github/workflows/issue-audit.yml",
    ];
    expect(gates.filter(p => !existsSync(join(ROOT, p)))).toEqual([]);
  });
});
