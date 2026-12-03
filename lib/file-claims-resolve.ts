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
 * Each side is read as a LIST of entries per owner, because main can already hold an owner twice
 * (#3596: two merged branches each left two entries, and the old merge refused every branch that
 * conflicted beside them). Per owner:
 * - a list the other two sides agree on (neither changed it) → kept exactly as it is, duplicates
 *   included: they are main's, and this branch did not write them;
 * - changed on one side only → that side's list;
 * - changed on both sides to different lists, or released on one side and changed on the other
 *   → a CONFLICT, named in `conflicts`. Git swaps stages 2 and 3 during a rebase, so "ours" is
 *   not the same side in every command and no choice here is safe; a person says which stands;
 * - a changed list that holds an owner twice where the base did not → a CONFLICT: a branch must
 *   never write a duplicate itself (`--claim` replaces an owner's entry, it never appends one).
 * An owner in `dropped` leaves whatever its entries are, and raises no conflict: its branch has
 * merged, so the claim protects nothing.
 * Order: base order, then `ours`' additions, then `theirs`'.
 */
export function mergeClaims(
  base: readonly FileClaim[],
  ours: readonly FileClaim[],
  theirs: readonly FileClaim[],
  dropped: ReadonlySet<string> = new Set(),
): { claims: FileClaim[]; conflicts: string[] } {
  const by = (cs: readonly FileClaim[]) => {
    const m = new Map<string, FileClaim[]>();
    for (const c of cs) m.set(c.owner, [...(m.get(c.owner) ?? []), c]);
    return m;
  };
  const [b, o, t] = [by(base), by(ours), by(theirs)];
  const owners = [...new Set([...base, ...ours, ...theirs].map(c => c.owner))].filter(x => !dropped.has(x));
  const sameList = (x: readonly FileClaim[], y: readonly FileClaim[]) =>
    x.length === y.length && x.every((e, i) => same(e, y[i]));
  const out: FileClaim[] = [];
  const conflicts: string[] = [];
  for (const owner of owners) {
    const [lb, lo, lt] = [b.get(owner) ?? [], o.get(owner) ?? [], t.get(owner) ?? []];
    let pick: readonly FileClaim[];
    if (sameList(lo, lb)) pick = lt;
    else if (sameList(lt, lb) || sameList(lo, lt)) pick = lo;
    else { conflicts.push(owner); continue; }
    if (pick.length > 1 && !sameList(pick, lb)) { conflicts.push(owner); continue; }
    out.push(...pick);
  }
  return conflicts.length > 0 ? { claims: [], conflicts } : { claims: out, conflicts };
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

/**
 * Read the conflicted index's stages, merge them, write the working file. Refuses rather than guessing.
 * `mergedOwners` names which owners' branches have merged (#3596): their claims are dropped. It must
 * return only owners it MEASURED as merged; an owner it could not read stays.
 */
export function resolveConflict(
  project: string,
  mergedOwners: (owners: readonly string[]) => ReadonlySet<string> = () => new Set(),
): ResolveResult {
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
  const all = [...new Set([...(b as FileClaim[]), ...(o as FileClaim[]), ...(t as FileClaim[])].map(e => e.owner))];
  const { claims: merged, conflicts } = mergeClaims(b as FileClaim[], o as FileClaim[], t as FileClaim[], mergedOwners(all));
  if (conflicts.length > 0) {
    return { status: "refused", reason: `${FILE_CLAIMS_PATH} lists an owner more than once where main did not, or both sides changed its entry differently; nothing written — edit ${FILE_CLAIMS_PATH} by hand for ${conflicts.join(", ")}` };
  }
  const bytes = JSON.stringify({ [FILE_CLAIMS_CONTROL_KEY]: merged }, null, 2) + "\n";
  const back = readFileClaims(bytes, FILE_CLAIMS_PATH);
  if (back.status !== "read") return { status: "refused", reason: `the merged registry would not read back — ${back.reason ?? back.status}; nothing written` };
  writeFileSync(join(project, FILE_CLAIMS_PATH), bytes);
  return { status: "resolved", owners: merged.length };
}
