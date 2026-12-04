/**
 * Stale cleanup utilities — extracted from StaleTTLCleanup.hook.ts
 *
 * Deep module: recursive file finder and TTL cleanup logic.
 * The hook file is a thin trigger that delegates here.
 *
 * Issue: #544, #469 (archive-then-purge)
 */

import { readdirSync, readFileSync, statSync, unlinkSync, existsSync, rmdirSync, renameSync, mkdirSync } from 'fs';
import { join, dirname } from 'path';
import { workRootOwnership, workRootRefusalLine, type WorkRootVerdict } from './runner-home';

/**
 * Recursively find files by name under a directory.
 */
function findFiles(dir: string, name: string): string[] {
  const results: string[] = [];
  try {
    const entries = readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        results.push(...findFiles(fullPath, name));
      } else if (entry.name === name) {
        results.push(fullPath);
      }
    }
  } catch {}
  return results;
}

export interface CleanupResult {
  deleted: number;
  logs: string[];
  /**
   * Whether the sweep declined to touch this root (#904).
   *
   * `deleted: 0` is what a refusal and a clean root both produce, so the
   * counts cannot carry this. See `lib/runner-home.ts`.
   */
  refused: boolean;
}

export interface ArchiveResult {
  archived: number;
  purged: number;
  skipped: number;
  logs: string[];
  /** Whether the sweep declined to touch this root (#904). */
  refused: boolean;
}

/** A run directory is named `YYYYMMDD-HHMMSS_slug`; nothing else is the harness's to archive (#3733). */
const RUN_DIR_NAME = /^\d{8}-\d{6}_/;

/**
 * Archive and purge work directories.
 *
 * An orphan (no workflow-state.json) is archived only if its name is run-shaped.
 *
 * Archive phase: Move directories to .archive/ after archiveTtlMs (default 4h)
 * Purge phase: Delete archived directories after purgeTtlMs (default 30d)
 * Migration: Move old _archived-* directories into .archive/
 */
export function archiveAndPurge(
  workDir: string,
  archiveTtlMs: number,
  purgeTtlMs: number,
  env: NodeJS.ProcessEnv = process.env,
): ArchiveResult {
  // Guarded here as well as in `cleanStaleFiles` because this is exported and
  // destructive. A refusal reachable only through the caller is a side door,
  // and the next caller walks through it (#904).
  const verdict = workRootOwnership(workDir, env);
  if (!verdict.sweep) {
    return {
      archived: 0,
      purged: 0,
      skipped: 0,
      logs: [workRootRefusalLine(workDir, verdict)],
      refused: true,
    };
  }

  const now = Date.now();
  let archived = 0;
  let purged = 0;
  let skipped = 0;
  const logs: string[] = [];

  const archiveDir = join(workDir, '.archive');
  const sevenDaysMs = 7 * 24 * 60 * 60 * 1000;

  // Create .archive/ if it doesn't exist
  if (!existsSync(archiveDir)) {
    try {
      mkdirSync(archiveDir, { recursive: true });
    } catch {}
  }

  // Migration: Move old _archived-* directories into .archive/
  try {
    for (const entry of readdirSync(workDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (entry.name.startsWith('_archived-')) {
        try {
          const srcPath = join(workDir, entry.name);
          const destPath = join(archiveDir, entry.name);
          renameSync(srcPath, destPath);
          logs.push(`MIGRATED ${entry.name} to .archive/`);
        } catch {}
      }
    }
  } catch {}

  // Archive phase: scan top-level directories
  try {
    for (const entry of readdirSync(workDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;

      // Skip hidden directories (except .archive itself)
      if (entry.name.startsWith('.')) continue;

      const dirPath = join(workDir, entry.name);
      const workflowStatePath = join(dirPath, 'workflow-state.json');

      try {
        let shouldArchive = false;
        let reason = '';

        if (existsSync(workflowStatePath)) {
          const data = JSON.parse(readFileSync(workflowStatePath, 'utf-8'));
          const phase = data.phase || '';
          const isActivePhase = ['BUILD', 'VERIFY', 'SCOPE'].includes(phase);
          const ageMs = now - statSync(workflowStatePath).mtimeMs;

          if (isActivePhase && ageMs < sevenDaysMs) {
            // Active work, skip
            skipped++;
            continue;
          } else if (isActivePhase && ageMs >= sevenDaysMs) {
            // Hard TTL exceeded
            shouldArchive = true;
            reason = `phase=${phase} age=${Math.floor(ageMs / 86400000)}d (7-day hard TTL)`;
          } else if (ageMs > archiveTtlMs) {
            // Non-active phase, exceeded archive TTL
            shouldArchive = true;
            reason = `phase=${phase} age=${Math.floor(ageMs / 60000)}m`;
          }
        } else {
          // Orphaned directory (no workflow-state.json).
          //
          // Age-checked like every other branch here (#132). This used to
          // archive on sight, which made "has not written workflow-state.json
          // YET" indistinguishable from "never will" — so a run that writes
          // any other artifact first could have its directory renamed out
          // from under it while still live. That happened to a real run
          // holding its own PRD, and it is why compliance grades turn up in
          // .archive: a mid-run move splits one run's artifacts across two
          // paths with nothing recording that they belong together.
          //
          // mtime of the directory, since there is no state file to read.
          //
          // And shape-checked (#3733). The work root is shared with other
          // tools' directories (`launch`, `etag-cache`, `sweep-cache`,
          // `mast-jobs`), which never hold a state file. Only a directory
          // named like a run (`YYYYMMDD-HHMMSS_slug`, 21 of 21 archived runs)
          // is ours to move; anything else is counted skipped and left alone.
          if (!RUN_DIR_NAME.test(entry.name)) {
            skipped++;
            continue;
          }
          const ageMs = now - statSync(dirPath).mtimeMs;
          if (ageMs > archiveTtlMs) {
            shouldArchive = true;
            reason = `orphaned (no workflow-state.json) age=${Math.floor(ageMs / 60000)}m`;
          } else {
            skipped++;
            continue;
          }
        }

        if (shouldArchive) {
          const destPath = join(archiveDir, entry.name);
          renameSync(dirPath, destPath);
          archived++;
          logs.push(`ARCHIVED ${entry.name} reason=${reason}`);
        }
      } catch {}
    }
  } catch {}

  // Purge phase: delete old archived directories
  if (existsSync(archiveDir)) {
    try {
      for (const entry of readdirSync(archiveDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;

        const archivedPath = join(archiveDir, entry.name);
        try {
          const ageMs = now - statSync(archivedPath).mtimeMs;
          if (ageMs > purgeTtlMs) {
            rmdirSync(archivedPath, { recursive: true });
            purged++;
            logs.push(`PURGED ${entry.name} age=${Math.floor(ageMs / 86400000)}d`);
          }
        } catch {}
      }
    } catch {}
  }

  // Clean empty directories in .archive/
  if (existsSync(archiveDir)) {
    try {
      for (const entry of readdirSync(archiveDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        try {
          const archEntryPath = join(archiveDir, entry.name);
          if (readdirSync(archEntryPath).length === 0) {
            rmdirSync(archEntryPath);
          }
        } catch {}
      }
    } catch {}
  }

  return { archived, purged, skipped, logs, refused: false };
}

/**
 * Clean stale .ship-active files and archive work directories.
 * Returns count of deleted files and log messages.
 */
export function cleanStaleFiles(
  workDir: string,
  fourHoursMs: number,
  sevenDaysMs: number,
  env: NodeJS.ProcessEnv = process.env,
): CleanupResult {
  // Decided before the `.ship-active` walk, not just before the archive pass:
  // a sibling runner's `.ship-active` is state it is relying on, and deleting
  // it is the same harm one function lower down (#904).
  const verdict: WorkRootVerdict = workRootOwnership(workDir, env);
  if (!verdict.sweep) {
    return { deleted: 0, logs: [workRootRefusalLine(workDir, verdict)], refused: true };
  }

  const now = Date.now();
  let deleted = 0;
  const logs: string[] = [];

  // Clean .ship-active > 4h old
  for (const f of findFiles(workDir, '.ship-active')) {
    try {
      const ageMs = now - statSync(f).mtimeMs;
      if (ageMs > fourHoursMs) {
        logs.push(`DELETED .ship-active age=${Math.floor(ageMs / 60000)}m path=${f}`);
        unlinkSync(f);
        deleted++;
      }
    } catch {}
  }

  // Archive and purge work directories
  const thirtyDaysMs = 30 * 24 * 60 * 60 * 1000;
  const archiveResult = archiveAndPurge(workDir, fourHoursMs, thirtyDaysMs, env);

  // Merge logs
  logs.push(...archiveResult.logs);

  return { deleted, logs, refused: archiveResult.refused };
}
