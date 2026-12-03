/**
 * Resolve a merge conflict in `specs/file-claims.json` (#3408, item 2).
 *
 * 32 of 63 rungate shepherds hit this conflict, at about 93 calls, and merged
 * the JSON by hand. Every worker appends its own claim to the same array, so
 * two branches that each added an entry conflict at the array's tail although
 * neither touched the other's entry. The merge is by OWNER, which is the
 * registry's key: `claim-files` replaces an owner's entry and never appends a
 * second one (the `--claim` branch of `scripts/claim-files.ts`).
 *
 * `mergeClaims` is the pure three-way merge; `resolveConflict` reads the
 * index's three stages and writes the merged file. It never runs `git add`:
 * the caller stages and commits, so a wrong resolution is a diff to read, not
 * a commit.
 */
import { spawnSync } from "child_process";
import { writeFileSync } from "fs";
import { join } from "path";

import { FILE_CLAIMS_CONTROL_KEY, FILE_CLAIMS_PATH, readFileClaims, type FileClaim } from "./file-claims.ts";

/** Equal by content, whatever order the keys were written in. */
const canon = (c: FileClaim | undefined): string =>
  c === undefined ? "absent" : JSON.stringify(Object.fromEntries(Object.entries(c).sort(([a], [b]) => (a < b ? -1 : 1))));
const same = (a: FileClaim | undefined, b: FileClaim | undefined): boolean => canon(a) === canon(b);

/**
 * Three-way merge of two claim lists by owner.
 *
 * - removed on one side (in base, absent there) and not changed on the other → removed;
 * - removed on one side and changed on the other → a CONFLICT (delete vs modify);
 * - changed on one side only → that side's entry;
 * - changed on both sides to different entries → a CONFLICT, named in `conflicts`. Git swaps
 *   stages 2 and 3 during a rebase, so "ours" is not the same side in every command and no
 *   choice here is safe; the caller refuses and a person says which entry stands;
 * - added on one side → kept.
 * Order: base order, then `ours`' additions, then `theirs`'.
 */
export function mergeClaims(
  base: readonly FileClaim[],
  ours: readonly FileClaim[],
  theirs: readonly FileClaim[],
): { claims: FileClaim[]; conflicts: string[] } {
  const by = (cs: readonly FileClaim[]) => new Map(cs.map(c => [c.owner, c]));
  const [b, o, t] = [by(base), by(ours), by(theirs)];
  const owners = [...new Set([...base, ...ours, ...theirs].map(c => c.owner))];
  const out: FileClaim[] = [];
  const conflicts: string[] = [];
  // A registry with one owner listed twice cannot be merged by owner: `by` would keep only the
  // last entry and silently drop the earlier claims. Name the owner and refuse.
  for (const side of [base, ours, theirs]) {
    const seen = new Set<string>();
    for (const c of side) {
      if (seen.has(c.owner) && !conflicts.includes(c.owner)) conflicts.push(c.owner);
      seen.add(c.owner);
    }
  }
  if (conflicts.length > 0) return { claims: [], conflicts };
  for (const owner of owners) {
    const [cb, co, ct] = [b.get(owner), o.get(owner), t.get(owner)];
    if (cb !== undefined && (co === undefined || ct === undefined)) {
      const survivor = co ?? ct;
      // One side released the owner. If the other side left the entry alone, the release stands;
      // if it changed the entry, that is delete-vs-modify and a person decides, not this merge.
      if (survivor !== undefined && !same(survivor, cb)) conflicts.push(owner);
      continue;
    }
    if (same(co, cb)) { if (ct) out.push(ct); continue; }
    if (same(ct, cb)) { if (co) out.push(co); continue; }
    if (co !== undefined && ct !== undefined && !same(co, ct)) conflicts.push(owner);
    out.push((co ?? ct) as FileClaim);
  }
  return { claims: out, conflicts };
}

export type ResolveResult = { status: "resolved"; owners: number } | { status: "refused"; reason: string };

/** Which stages the index holds for the file; null when git could not say (UNMEASURED, not "none"). */
function stagesPresent(project: string): Set<number> | null {
  const r = spawnSync("git", ["-C", project, "ls-files", "-u", "--", FILE_CLAIMS_PATH], { encoding: "utf8" });
  if (r.status !== 0) return null;
  return new Set(r.stdout.split("\n").filter(l => l !== "").map(l => Number(l.split(/\s+/)[2])));
}

/** A stage's content: null when the stage is absent from the index, `unread` when it is there and git failed to show it. */
function stage(project: string, n: 1 | 2 | 3, present: Set<number>): string | null | "unread" {
  if (!present.has(n)) return null;
  const r = spawnSync("git", ["-C", project, "show", `:${n}:${FILE_CLAIMS_PATH}`], { encoding: "utf8" });
  return r.status === 0 ? r.stdout : "unread";
}

/** Read the conflicted index's stages, merge them, write the working file. Refuses rather than guessing. */
export function resolveConflict(project: string): ResolveResult {
  const present = stagesPresent(project);
  if (present === null) return { status: "refused", reason: `git could not list the index stages of ${FILE_CLAIMS_PATH}; nothing written` };
  const [base, ours, theirs] = ([1, 2, 3] as const).map(n => stage(project, n, present));
  if (base === "unread" || ours === "unread" || theirs === "unread") {
    return { status: "refused", reason: `a stage of ${FILE_CLAIMS_PATH} is in the index but git could not read it; nothing written` };
  }
  if (ours === null || theirs === null) {
    return { status: "refused", reason: `${FILE_CLAIMS_PATH} is not a both-sides content conflict here (stages 2 and 3 are not both in the index — a delete/modify conflict is for a person to decide, and a clean file has nothing to resolve); nothing written` };
  }
  // A missing base (both sides added the file) is the empty registry, not an error.
  const read = (raw: string | null, name: string) => {
    const r = readFileClaims(raw, FILE_CLAIMS_PATH);
    return r.status === "unreadable" ? `${name}: ${r.reason}` : r.claims;
  };
  const [b, o, t] = [read(base, "base"), read(ours, "ours"), read(theirs, "theirs")];
  const bad = [b, o, t].find((x): x is string => typeof x === "string");
  if (bad !== undefined) return { status: "refused", reason: `a side of the conflict is unreadable — ${bad}` };
  const { claims: merged, conflicts } = mergeClaims(b as FileClaim[], o as FileClaim[], t as FileClaim[]);
  if (conflicts.length > 0) {
    return { status: "refused", reason: `${FILE_CLAIMS_PATH} lists an owner more than once, or both sides changed its entry differently; nothing written — edit ${FILE_CLAIMS_PATH} by hand for ${conflicts.join(", ")}` };
  }
  const bytes = JSON.stringify({ [FILE_CLAIMS_CONTROL_KEY]: merged }, null, 2) + "\n";
  const back = readFileClaims(bytes, FILE_CLAIMS_PATH);
  if (back.status !== "read") return { status: "refused", reason: `the merged registry would not read back — ${back.reason ?? back.status}; nothing written` };
  writeFileSync(join(project, FILE_CLAIMS_PATH), bytes);
  return { status: "resolved", owners: merged.length };
}
