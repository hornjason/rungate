/**
 * Which stored run artefacts a sweep deletes, and the line it logs for each.
 */

export interface StoredArtefact {
  name: string;
  /** When it was uploaded, in milliseconds since the epoch. */
  uploadedAt: number;
  /** The pull request whose run uploaded it while that pull request is open, else null. */
  heldByPullRequest: number | null;
}

/** How many days an artefact is kept. */
export const RETENTION_DAYS = 30;

const DAY_MS = 24 * 60 * 60 * 1000;

/** The artefacts a sweep at `now` deletes. */
export function artefactsToDelete(stored: readonly StoredArtefact[], now: number): StoredArtefact[] {
  return stored.filter(a => now - a.uploadedAt > RETENTION_DAYS * DAY_MS && a.heldByPullRequest === null);
}

/** The sweep's log line for one artefact. */
export function describeArtefact(a: StoredArtefact): string {
  const held = a.heldByPullRequest === null ? "" : `, held by #${a.heldByPullRequest}`;
  return `${a.name}, uploaded ${new Date(a.uploadedAt).toISOString()}${held}`;
}
