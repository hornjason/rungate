import { existsSync, readdirSync, readFileSync } from "fs";
import { join } from "path";

/**
 * The two behavioral-criterion ratchets (#328 ticked, #758 unmeasured), kept
 * as one entry per criterion in `.claude/behavioral-ratchet/<ID>.json`
 * instead of as two shared numbers (#3957).
 *
 * Why a directory and not a sorted list in one file: two pull requests that
 * each tick a criterion append to the same place, and git conflicts on two
 * insertions at one spot. A file per criterion names a path no other pull
 * request writes, so any two merge in either order and the ratchet is the
 * count of entries. Raising a ratchet is adding your own entry; lowering
 * it is deleting one (ticked) or setting `unmeasured` false (it gained a
 * reading). No pull request edits a number another one edits.
 */
export const BEHAVIORAL_RATCHET_DIR = ".claude/behavioral-ratchet";

export interface RatchetEntry {
  id: string;
  issue: number;
  date: string;
  /** True while the criterion's tick has no committed reading (#758). */
  unmeasured: boolean;
  reason: string;
}

/** Read every entry, sorted by id; a malformed one throws naming its file. */
export function readRatchetEntries(dir: string): RatchetEntry[] {
  if (!existsSync(dir)) throw new Error(`behavioral ratchet directory is missing: ${dir}`);
  const out: RatchetEntry[] = [];
  for (const name of readdirSync(dir).filter(n => n.endsWith(".json")).sort()) {
    const bad = (why: string) => new Error(`${name}: ${why}`);
    let e: Partial<RatchetEntry>;
    try {
      e = JSON.parse(readFileSync(join(dir, name), "utf-8")) as Partial<RatchetEntry>;
    } catch (err) {
      throw bad(`is not valid JSON (${(err as Error).message})`);
    }
    if (e.id !== name.slice(0, -".json".length)) throw bad(`id "${e.id}" does not match the file name`);
    if (!Number.isInteger(e.issue)) throw bad("issue is not an integer");
    if (typeof e.date !== "string" || !/^20\d\d-\d\d-\d\d$/.test(e.date)) throw bad("date is not YYYY-MM-DD");
    if (typeof e.unmeasured !== "boolean") throw bad("unmeasured is not a boolean");
    if (typeof e.reason !== "string" || e.reason.trim() === "") throw bad("reason is blank");
    out.push(e as RatchetEntry);
  }
  return out;
}

export interface RatchetVerdict {
  /** In the population but with no entry: a rise nobody declared. */
  unlisted: string[];
  /** Has an entry but is not in the population: a fall nobody banked. */
  stale: string[];
}

/** Compare the population the repository holds with the ids an entry declares. */
export function ratchetVerdict(population: string[], declared: string[]): RatchetVerdict {
  const have = new Set(population);
  const want = new Set(declared);
  return {
    unlisted: [...have].filter(id => !want.has(id)).sort(),
    stale: [...want].filter(id => !have.has(id)).sort(),
  };
}

export const tickedIds = (entries: RatchetEntry[]): string[] => entries.map(e => e.id);
export const unmeasuredIds = (entries: RatchetEntry[]): string[] =>
  entries.filter(e => e.unmeasured).map(e => e.id);
