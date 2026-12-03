/**
 * Resolve a merge conflict in `specs/file-claims.json` (#3408, item 2).
 *
 * 32 of 63 rungate shepherds hit this conflict, at about 93 calls, and merged
 * the JSON by hand. Every worker appends its own claim to the same array, so
 * two branches that each added an entry conflict at the array's tail although
 * neither touched the other's entry. The merge is by OWNER, which is the
 * registry's key: `claim-files` replaces an owner's entry and never appends a
 * second one (`claimFiles` in `scripts/claim-files.ts`).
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

const same = (a: FileClaim | undefined, b: FileClaim | undefined): boolean => JSON.stringify(a) === JSON.stringify(b);

/**
 * Three-way merge of two claim lists by owner.
 *
 * - removed on one side (in base, absent there) and not changed on the other → removed;
 * - changed on one side only → that side's entry;
 * - changed on both sides to different entries → `ours`, the branch being merged INTO
 *   (during a rebase git swaps the stages, so that is the upstream's entry; an owner's
 *   entry is only written by its own branch, so the case needs two edits of one owner);
 * - added on one side → kept.
 * Order: base order, then `ours`' additions, then `theirs`'.
 */
export function mergeClaims(base: readonly FileClaim[], ours: readonly FileClaim[], theirs: readonly FileClaim[]): FileClaim[] {
  const by = (cs: readonly FileClaim[]) => new Map(cs.map(c => [c.owner, c]));
  const [b, o, t] = [by(base), by(ours), by(theirs)];
  const owners = [...new Set([...base, ...ours, ...theirs].map(c => c.owner))];
  const out: FileClaim[] = [];
  for (const owner of owners) {
    const [cb, co, ct] = [b.get(owner), o.get(owner), t.get(owner)];
    if (cb !== undefined && (co === undefined || ct === undefined)) {
      const survivor = co ?? ct;
      // A side that dropped the entry wins unless the other side changed it.
      if (survivor !== undefined && !same(survivor, cb)) out.push(survivor);
      continue;
    }
    if (same(co, cb)) { if (ct) out.push(ct); continue; }
    if (same(ct, cb)) { if (co) out.push(co); continue; }
    out.push((co ?? ct) as FileClaim);
  }
  return out;
}

export type ResolveResult = { status: "resolved"; owners: number } | { status: "refused"; reason: string };

function stage(project: string, n: 1 | 2 | 3): string | null {
  const r = spawnSync("git", ["-C", project, "show", `:${n}:${FILE_CLAIMS_PATH}`], { encoding: "utf8" });
  return r.status === 0 ? r.stdout : null;
}

/** Read the conflicted index's stages, merge them, write the working file. Refuses rather than guessing. */
export function resolveConflict(project: string): ResolveResult {
  const [base, ours, theirs] = ([1, 2, 3] as const).map(n => stage(project, n));
  if (ours === null || theirs === null) {
    return { status: "refused", reason: `${FILE_CLAIMS_PATH} is not in conflict here (stages 2 and 3 are not both in the index); nothing to resolve` };
  }
  // A missing base (both sides added the file) is the empty registry, not an error.
  const read = (raw: string | null, name: string) => {
    const r = readFileClaims(raw, FILE_CLAIMS_PATH);
    return r.status === "unreadable" ? `${name}: ${r.reason}` : r.claims;
  };
  const [b, o, t] = [read(base, "base"), read(ours, "ours"), read(theirs, "theirs")];
  const bad = [b, o, t].find((x): x is string => typeof x === "string");
  if (bad !== undefined) return { status: "refused", reason: `a side of the conflict is unreadable — ${bad}` };
  const merged = mergeClaims(b as FileClaim[], o as FileClaim[], t as FileClaim[]);
  const bytes = JSON.stringify({ [FILE_CLAIMS_CONTROL_KEY]: merged }, null, 2) + "\n";
  const back = readFileClaims(bytes, FILE_CLAIMS_PATH);
  if (back.status !== "read") return { status: "refused", reason: `the merged registry would not read back — ${back.reason ?? back.status}; nothing written` };
  writeFileSync(join(project, FILE_CLAIMS_PATH), bytes);
  return { status: "resolved", owners: merged.length };
}
