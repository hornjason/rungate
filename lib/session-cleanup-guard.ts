/**
 * session-cleanup-guard.ts — the two bounds StaleTTLCleanup puts on itself (#3658).
 *
 * StaleTTLCleanup runs at every SessionStart, and the session waits for it before its first
 * prompt. A fleet starts dozens an hour, so the per-session sweep is duplicate work on a
 * machine that is already loaded, and one run reached the hook's 600 s timeout and was
 * cancelled without a word.
 *
 *   1. `skipSessionCleanup` — RUNGATE_SKIP_SESSION_CLEANUP=1 (and only a set, non-empty,
 *      non-"0" value) limits the hook to its cheap TTL file checks.
 *   2. `armWatchdog` — a run past `boundMs` is killed and a line says so. The watchdog is a
 *      worker thread, not a timer on the main thread: the cleanup steps call `git` and `gh`
 *      synchronously, and a timer on a blocked thread never fires.
 */
import { appendFileSync } from "fs";
import { Worker } from "worker_threads";

export const SKIP_ENV = "RUNGATE_SKIP_SESSION_CLEANUP";
export const BOUND_ENV = "RUNGATE_SESSION_CLEANUP_BOUND_MS";
/** Well under the 600 s SessionStart timeout, so the hook's own line is the one that gets written. */
export const DEFAULT_BOUND_MS = 120_000;

export function skipSessionCleanup(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = (env[SKIP_ENV] ?? "").trim();
  return v !== "" && v !== "0";
}

/** The bound in ms: the override when it is a positive integer, else the default. */
export function boundMs(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env[BOUND_ENV]);
  return Number.isInteger(n) && n > 0 ? n : DEFAULT_BOUND_MS;
}

const WATCHDOG_SOURCE = `
const { workerData } = require("worker_threads");
const { appendFileSync } = require("fs");
setTimeout(() => {
  try { appendFileSync(workerData.logPath, workerData.stamp + " SESSION cleanup stopped: still running after " + workerData.ms + " ms, the hook's own bound (" + workerData.boundEnv + "); the rest of this run did not happen\\n"); } catch {}
  process.kill(workerData.pid, "SIGKILL");
}, workerData.ms);
`;

/** Start the watchdog. It does not keep the process alive: a hook that finishes exits normally. */
export function armWatchdog(logPath: string, ms: number, stamp: string): Worker | null {
  try {
    const url = URL.createObjectURL(new Blob([WATCHDOG_SOURCE], { type: "text/javascript" }));
    const w = new Worker(url, { workerData: { logPath, ms, stamp, pid: process.pid, boundEnv: BOUND_ENV } });
    w.unref();
    return w;
  } catch (e) {
    // Unarmed is not silent: the run goes on, and the log says it has no bound.
    try { appendFileSync(logPath, `${stamp} SESSION cleanup UNBOUNDED: watchdog did not start: ${e}\n`); } catch {}
    return null;
  }
}
