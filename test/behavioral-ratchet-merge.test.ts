import { describe, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { spawnSync } from "child_process";
import { behavioralCensus } from "../lib/behavioral-cache";
import { extractSCs, isBehavioralSC } from "../lib/conformity";
import { collectSpecFiles } from "../lib/spec-files";
import {
  BEHAVIORAL_RATCHET_DIR,
  ratchetVerdict,
  readRatchetEntries,
  tickedIds,
  unmeasuredIds,
} from "../lib/behavioral-ratchet";

/**
 * #3957 — two pull requests that each tick a behavioral criterion must merge
 * in either order with no conflict and no red. The ratchets are one entry per
 * criterion, so each pull request writes a path no other one writes.
 *
 * The harness is a real git repository: a base holding the shipped entries,
 * two branches each adding its own entry, merged both ways. A second repo
 * runs the OLD shape (a shared counter and a numbered comment) through the
 * same two merges and must conflict, so a harness that cannot see a conflict
 * is caught here rather than certifying the new shape by never looking.
 */

const ROOT = join(import.meta.dir, "..");

/** A numeric ratchet: a constant named *RATCHET* holding a literal, or the entry count compared with one. */
function declaresSharedNumber(src: string): boolean {
  return (
    /\b\w*ratchet\w*\s*(:\s*number\s*)?=\s*\d+/i.test(src) ||
    /ENTRIES\)?\.length\)?\.to\w+\(\s*\d+/.test(src)
  );
}

/** Ticked `(behavioral)` ids read off a specs directory the way the ratchet suites read it. */
function tickedBehavioralIds(specsDir: string): string[] {
  const ids: string[] = [];
  for (const rel of collectSpecFiles(specsDir)) {
    for (const sc of extractSCs(readFileSync(join(specsDir, rel), "utf-8"), rel)) {
      if (sc.checked && isBehavioralSC(sc)) ids.push(sc.id);
    }
  }
  return ids.sort();
}

function git(cwd: string, ...args: string[]) {
  const r = spawnSync("git", args, { cwd, encoding: "utf-8" });
  return { status: r.status, out: (r.stdout ?? "") + (r.stderr ?? "") };
}

function initRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "ratchet-merge-"));
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.email", "t@example.invalid");
  git(dir, "config", "user.name", "t");
  git(dir, "config", "commit.gpgsign", "false");
  return dir;
}

function commitAll(dir: string, msg: string) {
  git(dir, "add", "-A");
  expect(git(dir, "commit", "-q", "-m", msg).status).toBe(0);
}

/** An entry for a made-up criterion, shaped like the shipped ones. */
function entryText(id: string, issue: number): string {
  return JSON.stringify({ id, issue, date: "2026-12-07", unmeasured: true, reason: `ticked by a test for ${id}.` }, null, 2) + "\n";
}

function addEntry(dir: string, id: string, issue: number) {
  writeFileSync(join(dir, BEHAVIORAL_RATCHET_DIR, `${id}.json`), entryText(id, issue));
}

/** Two branches off one base, each ticking its own criterion, merged in the given order. */
function mergeBoth(repo: string, first: string, second: string) {
  git(repo, "checkout", "-q", "main");
  git(repo, "checkout", "-q", "-B", "result", "main");
  const a = git(repo, "merge", "--no-edit", first);
  const b = a.status === 0 ? git(repo, "merge", "--no-edit", second) : a;
  return b;
}

describe("#3957: two ticks merge in either order", () => {
  test("the shipped entries read, and both ratchets are their lengths", () => {
    const entries = readRatchetEntries(join(ROOT, BEHAVIORAL_RATCHET_DIR));
    expect(entries.length, "no entries read: the merge cases below would run on nothing").toBeGreaterThan(40);
    expect(tickedIds(entries).length).toBe(entries.length);
    expect(unmeasuredIds(entries).length).toBeLessThanOrEqual(entries.length);
  });

  for (const order of [["tick-a", "tick-b"], ["tick-b", "tick-a"]]) {
    test(`merging ${order.join(" then ")} leaves no conflict and a ratchet that counts both`, () => {
      const repo = initRepo();
      try {
        mkdirSync(join(repo, ".claude"), { recursive: true });
        cpSync(join(ROOT, BEHAVIORAL_RATCHET_DIR), join(repo, BEHAVIORAL_RATCHET_DIR), { recursive: true });
        cpSync(join(ROOT, "specs"), join(repo, "specs"), { recursive: true });
        commitAll(repo, "base");
        const baseIds = tickedBehavioralIds(join(repo, "specs"));
        expect(
          ratchetVerdict(baseIds, tickedIds(readRatchetEntries(join(repo, BEHAVIORAL_RATCHET_DIR)))),
          "the copied base is not itself consistent, so the merged result proves nothing",
        ).toEqual({ unlisted: [], stale: [] });

        // Each branch ticks a criterion in a spec of its own AND adds its entry, as a real
        // pull request does. The ids neighbour each other: a sorted list conflicts on exactly this.
        for (const [branch, id, issue] of [["tick-a", "SC-9001", 9001], ["tick-b", "SC-9002", 9002]] as const) {
          git(repo, "checkout", "-q", "-b", branch, "main");
          writeFileSync(join(repo, "specs", `FIXTURE-${id}.md`), `- [x] ${id}: a fixture criterion that is ticked (behavioral)\n`);
          addEntry(repo, id, issue);
          commitAll(repo, `tick ${id}`);
        }

        const merged = mergeBoth(repo, order[0], order[1]);
        expect(merged.status, merged.out).toBe(0);

        // The ratchet suites' own reading, taken off the merged tree.
        const entries = readRatchetEntries(join(repo, BEHAVIORAL_RATCHET_DIR));
        const population = tickedBehavioralIds(join(repo, "specs"));
        expect(population, "the merged specs do not hold both ticks, so the verdict below is vacuous").toEqual(
          expect.arrayContaining(["SC-9001", "SC-9002"]),
        );
        expect(population.length).toBe(baseIds.length + 2);
        expect(ratchetVerdict(population, tickedIds(entries)), "ticked ratchet disagrees with the merged specs").toEqual({ unlisted: [], stale: [] });
        const census = behavioralCensus(population, join(repo, "no-results.json"));
        expect(ratchetVerdict(census.unmeasured, unmeasuredIds(entries)), "unmeasured ratchet disagrees with the census of the merged tree").toEqual({ unlisted: [], stale: [] });
        expect(entries.length).toBe(baseIds.length + 2);
      } finally {
        rmSync(repo, { recursive: true, force: true });
      }
    });
  }

  test("the same two ticks against a shared counter DO conflict, so the harness can see one", () => {
    const repo = initRepo();
    try {
      const file = join(repo, "ratchet.test.ts");
      const base = "// 52: SC-1 is ticked by a test.\nconst BEHAVIORAL_TICKED_RATCHET = 52;\n";
      writeFileSync(file, base);
      commitAll(repo, "base");
      for (const [branch, id] of [["tick-a", "SC-9001"], ["tick-b", "SC-9002"]]) {
        git(repo, "checkout", "-q", "-b", branch, "main");
        writeFileSync(
          file,
          `// 52: SC-1 is ticked by a test.\n// 53: ${id} is ticked by a test.\nconst BEHAVIORAL_TICKED_RATCHET = 53;\n`,
        );
        commitAll(repo, `tick ${id}`);
      }
      const merged = mergeBoth(repo, "tick-a", "tick-b");
      expect(merged.status, "a shared counter merged cleanly: the harness cannot detect the conflict it exists to prevent").not.toBe(0);
      expect(merged.out).toContain("CONFLICT");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("neither ratchet test goes back to a shared number", () => {
    for (const f of ["test/behavioral-sc-ratchet.test.ts", "test/behavioral-unmeasured-census.test.ts"]) {
      const src = readFileSync(join(ROOT, f), "utf-8");
      expect(declaresSharedNumber(src), `${f} holds a shared ratchet number again: two pull requests that tick a criterion both edit it`).toBe(false);
      expect(src, `${f} no longer compares against the entries`).toContain("ratchetVerdict(");
      expect(src, `${f} no longer reads the entries`).toMatch(/readRatchetEntries\(\s*join\(/);
    }
  });

  test("the guard above flags each way of going back to a shared number", () => {
    const mutants = [
      "const BEHAVIORAL_TICKED_RATCHET = 53;",
      "export const UNMEASURED_RATCHET = 53;",
      "let BEHAVIORAL_TICKED_RATCHET = 53;",
      "const ticked_ratchet: number = 53;",
      "const CEILING_RATCHET=53",
      "expect(ENTRIES.length).toBe(53);",
      "expect(unmeasuredIds(ENTRIES).length).toBeLessThanOrEqual(53);",
    ];
    for (const m of mutants) expect(declaresSharedNumber(m), `not flagged: ${m}`).toBe(true);
    expect(declaresSharedNumber("const ENTRIES = readRatchetEntries(dir);\nexpect(stale).toEqual([]);")).toBe(false);
  });

  test("a malformed entry is refused by name, not read as absent", () => {
    const dir = mkdtempSync(join(tmpdir(), "ratchet-bad-"));
    try {
      writeFileSync(join(dir, "SC-1.json"), entryText("SC-2", 1));
      expect(() => readRatchetEntries(dir)).toThrow("SC-1.json");
      rmSync(join(dir, "SC-1.json"));
      writeFileSync(join(dir, "SC-3.json"), JSON.stringify({ id: "SC-3", issue: 1, date: "2026-12-07", unmeasured: true, reason: " " }));
      expect(() => readRatchetEntries(dir)).toThrow("reason is blank");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
