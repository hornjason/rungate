/**
 * One folder sync per repository at a time (#3067).
 *
 * HookCurrency is registered twice for SessionStart — through
 * `${CLAUDE_PROJECT_DIR}` and through `${RUNGATE_HOOKS_DIR}`, which is what
 * keeps the reporter reachable by a path that cannot be stale (see
 * `lib/hook-tree-currency.ts`). Both processes would otherwise fetch and
 * fast-forward the same folder at once. The second one to arrive skips and
 * says so; it does not wait, because a SessionStart that blocks on another
 * session is worse than one that reports "another session is syncing".
 *
 * The lock is a file created with `wx` (exclusive), keyed by the repository
 * root, in the temp directory rather than inside `.git` — a linked worktree's
 * `.git` is a file, and the lock must not become one more thing the sync
 * writes into the tree it is syncing. A lock older than `SYNC_LOCK_STALE_MS`
 * belongs to a process that died and is taken over.
 */

import { createHash } from "crypto";
import { closeSync, openSync, statSync, unlinkSync, writeSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

/** Older than any sync can run: a 60 s fetch plus a 60 s merge, with margin. */
export const SYNC_LOCK_STALE_MS = 10 * 60_000;

export function syncLockPath(root: string, dir: string = tmpdir()): string {
  const key = createHash("sha1").update(root).digest("hex").slice(0, 16);
  return join(dir, `rungate-folder-sync-${key}.lock`);
}

function take(path: string): boolean {
  try {
    const fd = openSync(path, "wx");
    writeSync(fd, String(process.pid));
    closeSync(fd);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw e;
  }
}

/**
 * Take the lock for `root`, or `null` when another live sync holds it.
 * The returned function releases it. `now` is injectable so staleness can be
 * tested without waiting ten minutes.
 */
export function acquireSyncLock(root: string, dir: string = tmpdir(), now = Date.now()): (() => void) | null {
  const path = syncLockPath(root, dir);
  if (!take(path)) {
    let stale: boolean;
    try {
      stale = now - statSync(path).mtimeMs > SYNC_LOCK_STALE_MS;
    } catch {
      stale = true; // released between the two calls: try once more below
    }
    if (!stale) return null;
    try {
      unlinkSync(path);
    } catch {
      // Already gone — whoever removed it, the retry below decides.
    }
    if (!take(path)) return null;
  }
  return () => {
    try {
      unlinkSync(path);
    } catch {
      // A lock already gone is released; nothing to report.
    }
  };
}
